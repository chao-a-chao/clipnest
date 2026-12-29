#import "FanPolicy.h"
#import "ThermalAuthorization.h"
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <IOKit/IOMessage.h>
#import <libproc.h>
#import <sys/stat.h>

@interface CNServiceDelegate : NSObject <NSXPCListenerDelegate, CNThermalService>
@property(nonatomic) CNFanPolicy *control;
@property(nonatomic) NSDictionary *authorization;
@property(nonatomic) BOOL sleeping;
@property(nonatomic) dispatch_source_t ownerExit;
@property(nonatomic) pid_t owner;
@property(nonatomic) uid_t user;
@property(nonatomic) NSTimer *poll;
@property(nonatomic) NSTimer *idle;
@end

/// 限制控制权属于当前控制台用户。切换用户时撤销原有策略。
static BOOL onConsole(uid_t user) {
    struct stat console;
    return user != 0 && stat("/dev/console", &console) == 0 && console.st_uid == user;
}

/// 从系统取得面板的常驻父进程，两者必须是同一个已签名应用的可执行文件。
static pid_t residentPID(pid_t panel) {
    struct proc_bsdinfo info = {0};
    char app[PROC_PIDPATHINFO_MAXSIZE], parent[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidinfo(panel, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info) ||
        info.pbi_ppid <= 1 || proc_pidpath(panel, app, sizeof(app)) <= 0 ||
        proc_pidpath(info.pbi_ppid, parent, sizeof(parent)) <= 0 || strcmp(app, parent)) return 0;
    return info.pbi_ppid;
}

@implementation CNServiceDelegate
/// XPC 校验安装时授权的精确签名，额外绑定用户和可执行路径。
- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    uid_t user = connection.effectiveUserIdentifier;
    if (user != [_authorization[@"uid"] unsignedIntValue] || !onConsole(user) ||
        !CNMatchesProcess(connection.processIdentifier, _authorization[@"path"], _authorization[@"client"])) return NO;
    connection.exportedInterface = [NSXPCInterface interfaceWithProtocol:@protocol(CNThermalService)];
    connection.exportedObject = self;
    [connection resume];
    return YES;
}

/// 面板进程归属于它的常驻父进程；常驻端自身（启动时恢复记住的策略，尚无面板）也可直接发起请求。
/// 两者都必须通过已授权应用签名校验，且只有与授权记录一致的应用进程才能成为所有者。
- (pid_t)ownerOf:(pid_t)pid {
    pid_t parent = residentPID(pid);
    if (parent) return parent;
    return CNMatchesProcess(pid, _authorization[@"path"], _authorization[@"client"]) ? pid : 0;
}

/// 仅在接管或恢复重试期间保留定时器与退出观察，用户关窗不会影响风扇。
- (void)updateTimer {
    [_idle invalidate];
    _idle = nil;
    if (!_control.plan && !_control.restoring) {
        if (_ownerExit) dispatch_source_cancel(_ownerExit);
        _ownerExit = nil;
        _owner = 0;
        [_poll invalidate];
        _poll = nil;
        // 关闭温控页后不保留空闲的特权进程，下次由 launchd 按需拉起。
        _idle = [NSTimer scheduledTimerWithTimeInterval:20 repeats:NO block:^(NSTimer *timer) {
            exit(0);
        }];
        return;
    }
    if (_poll) return;
    __weak CNServiceDelegate *weakSelf = self;
    _poll = [NSTimer scheduledTimerWithTimeInterval:2 repeats:YES block:^(NSTimer *timer) {
        CNServiceDelegate *service = weakSelf;
        if (!onConsole(service.user) || service.sleeping) [service.control releaseWithReason:@"已停止接管"];
        else [service.control tick:NSProcessInfo.processInfo.thermalState];
        [service updateTimer];
    }];
}

/// 先监听退出再确认父子关系，关闭进程恰好发生在授权期间也不能遗留控制。
- (BOOL)watch:(pid_t)parent panel:(pid_t)panel user:(uid_t)user {
    if (_owner) return _owner == parent && _user == user;
    _ownerExit = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, parent, DISPATCH_PROC_EXIT, dispatch_get_main_queue());
    if (!_ownerExit) return NO;
    _owner = parent;
    _user = user;
    __weak CNServiceDelegate *weakSelf = self;
    __weak dispatch_source_t token = _ownerExit;
    dispatch_source_set_event_handler(_ownerExit, ^{
        CNServiceDelegate *service = weakSelf;
        if (!token || service.ownerExit != token) return;
        [service.control releaseWithReason:@"ClipNest 已退出"];
        [service updateTimer];
    });
    dispatch_resume(_ownerExit);
    return [self ownerOf:panel] == parent;
}

/// 所有状态变更和电源事件在同一队列串行执行，不允许请求指定 PID 或任意寄存器。
- (NSDictionary *)handle:(NSDictionary *)message panel:(pid_t)panel user:(uid_t)user {
    pid_t parent = [self ownerOf:panel];
    if (!parent || user != [_authorization[@"uid"] unsignedIntValue] || !onConsole(user) ||
        !CNMatchesProcess(parent, _authorization[@"path"], _authorization[@"client"]) ||
        (_owner && (_owner != parent || _user != user)))
        return @{@"error":@"当前面板没有温控权限"};
    NSString *action = message[@"action"];
    if ([@"apply" isEqual:action]) {
        if (_sleeping || _control.restoring || [NSFileManager.defaultManager fileExistsAtPath:CNInstallLock])
            return @{@"error":@"正在休眠、恢复系统控制或更新助手"};
        if (!_control) {
            CNHardware *device = [CNHardware new];
            if (!device || ![device useJournal:CNJournal]) return @{@"error":@"无法连接温控硬件或读取恢复记录"};
            _control = [[CNFanPolicy alloc] initWithDevice:device];
        }
        if (![self watch:parent panel:panel user:user] || ![_control apply:message[@"plan"]]) {
            [self updateTimer];
            return @{@"error":_control.restoring ? @"未确认恢复，正在重试" : _control.error ?: @"无法启用此策略"};
        }
    } else if ([@"auto" isEqual:action]) {
        [_control releaseWithReason:nil];
    } else if (![@"read" isEqual:action]) return @{@"error":@"不支持此操作"};
    [self updateTimer];
    if (_control.restoring) return @{@"error":@"未确认恢复，正在重试"};
    if (_control.error) return @{@"notice":_control.error};
    return _control.plan ? @{@"plan":_control.plan} : @{};
}

/// XPC 只接受有长度限制的 JSON 数据，返回当前真实状态或明确失败。
- (void)request:(NSData *)message reply:(void (^)(NSData *))reply {
    NSXPCConnection *client = NSXPCConnection.currentConnection;
    pid_t panel = client.processIdentifier;
    uid_t user = client.effectiveUserIdentifier;
    dispatch_async(dispatch_get_main_queue(), ^{
        id input = message.length <= 1024 ? [NSJSONSerialization JSONObjectWithData:message options:0 error:nil] : nil;
        NSDictionary *output = [input isKindOfClass:NSDictionary.class] ?
            [self handle:input panel:panel user:user] : @{@"error":@"无效温控请求"};
        NSMutableDictionary *payload = [output mutableCopy];
        // 每个响应都带上助手源码修订号，客户端据此判断已安装助手是否仍与包内助手一致。
        payload[@"revision"] = [NSString stringWithUTF8String:CN_HELPER_REVISION];
        reply([NSJSONSerialization dataWithJSONObject:payload options:0 error:nil]);
    });
}
@end

static io_connect_t power;
/// 在确认睡眠前执行恢复。唤醒后只继续失败的释放操作，不恢复手动或曲线策略。
static void powerEvent(void *context, io_service_t service, natural_t event, void *argument) {
    CNServiceDelegate *delegate = (__bridge CNServiceDelegate *)context;
    if (event == kIOMessageSystemWillSleep) {
        delegate.sleeping = YES;
        [delegate.control releaseWithReason:nil];
        [delegate updateTimer];
    }
    if (event == kIOMessageCanSystemSleep || event == kIOMessageSystemWillSleep)
        IOAllowPowerChange(power, (long)argument);
    if (event == kIOMessageSystemHasPoweredOn) delegate.sleeping = NO;
}

/// 仅由系统服务管理器按需启动。缺少签名、睡眠通知或根权限时拒绝接管。
int main(void) {
    @autoreleasepool {
        if (geteuid() != 0) return 1;
        NSDictionary *authorization = CNInstalledAuthorization();
        NSString *requirement = authorization[@"client"];
        if (!requirement || !CNMatchesProcess(getpid(), CNInstalledHelper, authorization[@"helper"])) return 1;
        CNServiceDelegate *delegate = [CNServiceDelegate new];
        delegate.authorization = authorization;
        // 上次异常退出时按持久化记录恢复本次接管的模式，永远不重放旧策略。
        if ([NSFileManager.defaultManager fileExistsAtPath:CNJournal]) {
            CNHardware *device = [CNHardware new];
            if (!device || ![device useJournal:CNJournal]) return 1;
            delegate.control = [[CNFanPolicy alloc] initWithDevice:device];
            [delegate.control releaseWithReason:@"已恢复上次异常退出时的风扇控制"];
        }
        IONotificationPortRef port = NULL;
        io_object_t notifier = 0;
        power = IORegisterForSystemPower((__bridge void *)delegate, &port, powerEvent, &notifier);
        if (!power || !port) return 1;
        CFRunLoopAddSource(CFRunLoopGetMain(), IONotificationPortGetRunLoopSource(port), kCFRunLoopCommonModes);
        signal(SIGTERM, SIG_IGN);
        dispatch_source_t termination = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(termination, ^{
            for (int i=0; i<3; i++) {
                [delegate.control releaseWithReason:nil];
                if (!delegate.control.restoring) break;
            }
            exit(delegate.control.restoring ? 1 : 0);
        });
        dispatch_resume(termination);
        NSXPCListener *listener = [[NSXPCListener alloc] initWithMachServiceName:CNService];
        [listener setConnectionCodeSigningRequirement:requirement];
        listener.delegate = delegate;
        [delegate updateTimer];
        [listener resume];
        [NSRunLoop.mainRunLoop run];
        [delegate.control releaseWithReason:nil];
        [listener invalidate];
        dispatch_source_cancel(termination);
    }
    return 0;
}
