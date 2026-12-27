// 此测试不链接 IOKit，不注册 launchd 服务。使用本地临时签名验证双架构代码哈希和 XPC 连接。
#import "ThermalAuthorization.h"
#import "Thermal.h"
#import <assert.h>

@interface AuthPeer : NSObject <NSXPCListenerDelegate, CNThermalService>
@end
@implementation AuthPeer
/// 本地回环服务，仅回传测试字符串。
- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    connection.exportedInterface = [NSXPCInterface interfaceWithProtocol:@protocol(CNThermalService)];
    connection.exportedObject = self;
    [connection resume];
    return YES;
}
/// 测试接口不接触文件或硬件。
- (void)request:(NSData *)message reply:(void (^)(NSData *))reply { reply(message); }
@end

/// 验证 XPC 对匹配与不匹配签名要求的处理，所有连接均在测试进程内建立。
static BOOL exchange(NSXPCListener *listener, NSString *peerRequirement) {
    NSXPCConnection *connection = [[NSXPCConnection alloc] initWithListenerEndpoint:listener.endpoint];
    [connection setCodeSigningRequirement:peerRequirement];
    connection.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(CNThermalService)];
    [connection resume];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL matched = NO;
    id<CNThermalService> proxy = [connection remoteObjectProxyWithErrorHandler:^(NSError *error) {
        dispatch_semaphore_signal(done);
    }];
    NSData *message = [@"thermal test" dataUsingEncoding:NSUTF8StringEncoding];
    [proxy request:message reply:^(NSData *data) {
        matched = [data isEqual:message];
        dispatch_semaphore_signal(done);
    }];
    long result = dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 4*NSEC_PER_SEC));
    [connection invalidate];
    return result == 0 && matched;
}

/// 真实检查本进程的临时签名和路径；只生成安装脚本供隔离夹具验证，不执行安装。
int main(int argc, const char **argv) {
    @autoreleasepool {
        assert(argc == 3);
        NSURL *selfURL = NSBundle.mainBundle.executableURL.URLByResolvingSymlinksInPath;
        NSString *requirement = CNCodeRequirement(selfURL, @"app.clipnest.thermal.test");
        assert(requirement && [requirement containsString:@" or "] && CNValidRequirement(requirement));
        assert(CNMatchesProcess(getpid(), selfURL.path, requirement));
        assert(!CNMatchesProcess(getpid(), @"/wrong/path", requirement));
        // 代码哈希随二进制内容变化且可重复读取；标识不符或文件不存在时不返回哈希。
        NSString *hash = CNCodeHash(selfURL, @"app.clipnest.thermal.test");
        assert(hash.length == 40 && [hash isEqual:CNCodeHash(selfURL, @"app.clipnest.thermal.test")]);
        assert(!CNCodeHash(selfURL, @"app.clipnest.thermal.denied") && !CNCodeHash(selfURL, nil));
        assert(!CNCodeHash([NSURL fileURLWithPath:@"/nonexistent/ClipNestThermal"], @"app.clipnest.thermal.test"));
        NSString *wrong = @"identifier \"app.clipnest.thermal.denied\"";
        assert(!CNMatchesProcess(getpid(), selfURL.path, wrong));
        NSXPCListener *listener = NSXPCListener.anonymousListener;
        AuthPeer *peer = [AuthPeer new];
        listener.delegate = peer;
        [listener setConnectionCodeSigningRequirement:requirement];
        [listener resume];
        assert(exchange(listener,requirement));
        assert(!exchange(listener,wrong));
        [listener invalidate];

        NSDictionary *auth = @{@"uid":@501, @"path":@"/tmp/ClipNest's test $(false)", @"client":requirement, @"helper":requirement};
        NSString *script = CNInstallationCommand(auth,selfURL.path,NO);
        NSString *remove = CNInstallationCommand(nil,nil,YES);
        assert(script && remove);
        assert([script writeToFile:@(argv[1]) atomically:YES encoding:NSUTF8StringEncoding error:nil]);
        assert([remove writeToFile:@(argv[2]) atomically:YES encoding:NSUTF8StringEncoding error:nil]);
        puts("通过：双架构 ad-hoc、真实 XPC 双向校验、路径和拒绝错误签名");
    }
}
