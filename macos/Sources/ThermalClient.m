#import "Thermal.h"
#import "ThermalAuthorization.h"

/// 在面板工作线程发起短连接。超时后不自动重放写请求，由下一次读取确认实际状态。
static NSDictionary *request(NSString *requirement, NSDictionary *command) {
    NSXPCConnection *link = [[NSXPCConnection alloc] initWithMachServiceName:CNService options:NSXPCConnectionPrivileged];
    [link setCodeSigningRequirement:requirement];
    link.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(CNThermalService)];
    [link resume];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSData *response = nil;
    id<CNThermalService> service = [link remoteObjectProxyWithErrorHandler:^(NSError *error) {
        dispatch_semaphore_signal(done);
    }];
    [service request:[NSJSONSerialization dataWithJSONObject:command options:0 error:nil] reply:^(NSData *data) {
        response = data;
        dispatch_semaphore_signal(done);
    }];
    BOOL timeout = dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3*NSEC_PER_SEC)) != 0;
    [link invalidate];
    if (timeout || !response) return @{@"error":@"温控助手未响应，暂时无法确认控制状态", @"connectionError":@YES};
    return [NSJSONSerialization JSONObjectWithData:response options:0 error:nil];
}

/// 本次面板进程只验证一次随包签名。证书签名时要求跨版本一致，ad-hoc 签名时随代码哈希变化。
static NSDictionary *localAuthorization(void) {
    static NSDictionary *authorization;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSURL *bundle = NSBundle.mainBundle.bundleURL;
        NSURL *executable = NSBundle.mainBundle.executableURL.URLByResolvingSymlinksInPath;
        NSURL *helper = [bundle URLByAppendingPathComponent:@"Contents/Library/LaunchServices/ClipNestThermal"];
        NSString *clientRequirement = CNCodeRequirement(executable, @"app.clipnest.mac");
        NSString *helperRequirement = CNCodeRequirement(helper, CNHelper);
        if (clientRequirement && helperRequirement && CNMatchesProcess(getpid(), executable.path, clientRequirement)) {
            authorization = @{@"uid":@(getuid()), @"path":executable.path,
                @"client":clientRequirement, @"helper":helperRequirement};
        }
    });
    return authorization;
}

/// 包内助手签名有效，且已安装助手回报的源码修订号与包内一致，才视为当前版本。
/// 固定证书签名下应用更新后指定要求不变；助手源码未变时重新编译出的助手逻辑一致，可继续沿用，
/// 只有助手源码变化（旧助手可能缺少新策略）或旧助手无法回报修订号时才需要重新授权同步。
static BOOL helperCurrent(NSDictionary *result) {
    NSURL *bundled = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:
        @"Contents/Library/LaunchServices/ClipNestThermal"];
    NSString *revision = [result[@"revision"] isKindOfClass:NSString.class] ? result[@"revision"] : nil;
    return CNCodeHash(bundled, CNHelper) != nil && revision &&
        [revision isEqualToString:[NSString stringWithUTF8String:CN_HELPER_REVISION]];
}

/// 用户首次授权或版本变更后，由管理员安装一次。正常采样不触发授权，也不重装助手。
static NSDictionary *perform(NSDictionary *command) {
    NSString *action = command[@"action"];
    NSDictionary *local = localAuthorization();
    NSDictionary *installed = CNInstalledAuthorization();
    NSString *error = nil;
    if ([action isEqual:@"register"] && local) {
        // 仅调用者显式点击授权时弹出系统验证；安装完成后依然处于自动模式。
        NSString *helper = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:
            @"Contents/Library/LaunchServices/ClipNestThermal"].path;
        error = CNAuthorizeInstallation(local, helper, NO);
        installed = CNInstalledAuthorization();
    } else if ([action isEqual:@"uninstall"] && installed) {
        // 已接管时先请求恢复；助手也会在 SIGTERM 时回读确认，安装脚本禁止移除待恢复记录。
        if ([installed isEqual:local]) {
            NSDictionary *restored = request(local[@"helper"], @{@"action":@"auto"});
            if (restored[@"error"]) error = restored[@"error"];
        }
        if (!error) error = CNAuthorizeInstallation(nil, nil, YES);
        installed = CNInstalledAuthorization();
    }
    // 授权记录相同还不够：应用更新后包内助手源码可能已变，旧助手需重新授权同步。
    BOOL matches = installed && [installed isEqual:local];
    NSString *state = !local ? @"unsigned" : matches ? @"enabled" : installed ? @"update" : @"available";
    NSMutableDictionary *output = [NSMutableDictionary dictionaryWithObject:state forKey:@"service"];
    if (installed) output[@"installed"] = @YES;
    if (error) output[@"error"] = error;
    else if (matches) {
        NSDictionary *result = request(local[@"helper"], ([action isEqual:@"register"] || [action isEqual:@"uninstall"])
            ? @{@"action":@"read"} : command);
        if (result[@"connectionError"]) {
            // 匹配的安装存在但服务未应答时允许用户重新授权修复，不能把它当作已生效。
            output[@"service"] = @"repair";
            output[@"error"] = result[@"error"] ?: @"温控助手未响应，暂时无法确认控制状态";
        } else if (!result) {
            output[@"service"] = @"repair";
            output[@"error"] = @"温控助手返回无效数据";
        } else if (!helperCurrent(result)) {
            // 旧版助手无法回报修订号，或包内助手源码已变：保留当前安装，提示重新授权同步。
            output[@"service"] = @"update";
        } else {
            NSMutableDictionary *reply = [result mutableCopy];
            [reply removeObjectForKey:@"revision"];
            [output addEntriesFromDictionary:reply];
        }
    } else if (![action isEqual:@"read"] && ![action isEqual:@"register"] && ![action isEqual:@"uninstall"]) {
        output[@"error"] = @"温控助手未授权或应用版本已改变";
    }
    CNHardware *device = [CNHardware new];
    if (device) [output addEntriesFromDictionary:device.snapshot];
    else if (!output[@"error"]) output[@"error"] = @"无法读取本机温度和风扇";
    return output;
}

/// Rust 仅传递本次请求的 UTF-8 JSON；结果为独立分配的字符串，由调用者释放。
char *clipnest_thermal(const char *json) {
    @autoreleasepool {
        NSData *input = [NSData dataWithBytes:json length:strlen(json)];
        NSDictionary *command = [NSJSONSerialization JSONObjectWithData:input options:0 error:nil];
        if (![command isKindOfClass:NSDictionary.class]) return NULL;
        NSData *data = [NSJSONSerialization dataWithJSONObject:perform(command) options:0 error:nil];
        return data ? strndup(data.bytes, data.length) : NULL;
    }
}
