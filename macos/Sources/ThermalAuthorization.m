#import "ThermalAuthorization.h"
#import "Thermal.h"
#import <Security/Security.h>
#import <libproc.h>
#import <sys/stat.h>

/// 读取已校验二进制的指定要求：使用固定证书签名时只绑定证书与标识，更新版本后保持不变；
/// ad-hoc 签名时绑定各架构的代码哈希，覆盖 Rosetta 与原生运行。
NSString *CNCodeRequirement(NSURL *url, NSString *identifier) {
    if (!url) return nil;
    SecStaticCodeRef code = NULL;
    SecRequirementRef requirement = NULL;
    CFStringRef text = NULL;
    NSString *result = nil;
    OSStatus status = SecStaticCodeCreateWithPath((__bridge CFURLRef)url, 0, &code);
    if (status == errSecSuccess) status = SecStaticCodeCheckValidity(code, kSecCSStrictValidate, NULL);
    CFDictionaryRef raw = NULL;
    if (status == errSecSuccess) status = SecCodeCopySigningInformation(code, kSecCSSigningInformation, &raw);
    NSDictionary *info = CFBridgingRelease(raw);
    if (status == errSecSuccess && ![identifier isEqual:info[(__bridge NSString *)kSecCodeInfoIdentifier]]) {
        status = errSecCSBadBundleFormat;
    }
    if (status == errSecSuccess) status = SecCodeCopyDesignatedRequirement(code, kSecCSDefaultFlags, &requirement);
    if (status == errSecSuccess) status = SecRequirementCopyString(requirement, kSecCSDefaultFlags, &text);
    if (text) {
        if (status == errSecSuccess) result = CFBridgingRelease(text);
        else CFRelease(text);
    }
    if (requirement) CFRelease(requirement);
    if (code) CFRelease(code);
    return CNValidRequirement(result) ? result : nil;
}

/// 先校验签名与标识，再返回代码哈希的十六进制文本；固定证书签名下证书不变，哈希仍随二进制内容变化。
NSString *CNCodeHash(NSURL *url, NSString *identifier) {
    if (!url || ![identifier isKindOfClass:NSString.class] || !identifier.length) return nil;
    SecStaticCodeRef code = NULL;
    CFDictionaryRef raw = NULL;
    NSString *result = nil;
    OSStatus status = SecStaticCodeCreateWithPath((__bridge CFURLRef)url, 0, &code);
    if (status == errSecSuccess) status = SecStaticCodeCheckValidity(code, kSecCSStrictValidate, NULL);
    if (status == errSecSuccess) status = SecCodeCopySigningInformation(code, kSecCSSigningInformation, &raw);
    NSDictionary *info = CFBridgingRelease(raw);
    NSData *unique = status == errSecSuccess && [identifier isEqual:info[(__bridge NSString *)kSecCodeInfoIdentifier]] ?
        info[(__bridge NSString *)kSecCodeInfoUnique] : nil;
    if ([unique isKindOfClass:NSData.class] && unique.length) {
        const unsigned char *bytes = unique.bytes;
        NSMutableString *hex = [NSMutableString stringWithCapacity:unique.length * 2];
        for (NSUInteger i = 0; i < unique.length; i++) [hex appendFormat:@"%02x", bytes[i]];
        result = hex;
    }
    if (code) CFRelease(code);
    return result;
}

/// 解析签名要求后立即释放 Security 对象。
BOOL CNValidRequirement(NSString *requirement) {
    if (![requirement isKindOfClass:NSString.class] || !requirement.length || requirement.length > 512) return NO;
    SecRequirementRef parsed = NULL;
    OSStatus status = SecRequirementCreateWithString((__bridge CFStringRef)requirement, 0, &parsed);
    if (parsed) CFRelease(parsed);
    return status == errSecSuccess;
}

/// 拒绝符号链接、非 root 所有和任何普通用户可写入的路径。
static BOOL protectedPath(NSString *path, BOOL directory) {
    struct stat info;
    return lstat(path.fileSystemRepresentation, &info) == 0 && info.st_uid == 0 &&
        !(info.st_mode & 022) && (directory ? S_ISDIR(info.st_mode) : S_ISREG(info.st_mode));
}

/// 授权文件无秘密，但只能由管理员安装流程写入。
NSDictionary *CNInstalledAuthorization(void) {
    if (!protectedPath(@"/Library", YES) || !protectedPath(CNRoot, YES) ||
        !protectedPath(CNDirectory, YES) || !protectedPath(CNConfig, NO) ||
        !protectedPath(CNInstalledHelper, NO)) return nil;
    NSData *data = [NSData dataWithContentsOfFile:CNConfig];
    if (!data || data.length > 4096) return nil;
    id config = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![config isKindOfClass:NSDictionary.class]) return nil;
    NSString *path = config[@"path"];
    if (![path isKindOfClass:NSString.class] || ![path hasPrefix:@"/"] ||
        ![config[@"uid"] isKindOfClass:NSNumber.class] || [config[@"uid"] unsignedIntValue] == 0 ||
        !CNValidRequirement(config[@"client"]) || !CNValidRequirement(config[@"helper"])) return nil;
    return config;
}

/// 父进程额外验证运行时签名和已授权路径。XPC 自身仍负责校验连接的消息发送者。
BOOL CNMatchesProcess(pid_t pid, NSString *path, NSString *requirement) {
    char buffer[PROC_PIDPATHINFO_MAXSIZE];
    if (pid <= 1 || proc_pidpath(pid, buffer, sizeof(buffer)) <= 0 ||
        ![path isEqual:[[NSString stringWithUTF8String:buffer] stringByResolvingSymlinksInPath]]) return NO;
    SecCodeRef code = NULL;
    SecRequirementRef parsed = NULL;
    NSDictionary *attrs = @{(__bridge NSString *)kSecGuestAttributePid:@(pid)};
    OSStatus status = SecRequirementCreateWithString((__bridge CFStringRef)requirement, 0, &parsed);
    if (status == errSecSuccess) status = SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attrs, 0, &code);
    if (status == errSecSuccess) status = SecCodeCheckValidity(code, 0, parsed);
    if (code) CFRelease(code);
    if (parsed) CFRelease(parsed);
    return status == errSecSuccess;
}

#ifndef CN_HELPER
/// 每个外来字符串都作为单个 shell 参数，避免路径中的引号、空格或美元符号改变命令。
static NSString *quoted(NSString *value) {
    return [NSString stringWithFormat:@"'%@'", [value stringByReplacingOccurrencesOfString:@"'" withString:@"'\"'\"'"]];
}

/// 安装助手到 root 目录。先建立暂存和校验，再停止旧服务；失败时恢复旧安装。
NSString *CNInstallationCommand(NSDictionary *authorization, NSString *helperPath, BOOL remove) {
    NSData *config = remove ? nil : [NSJSONSerialization dataWithJSONObject:authorization options:0 error:nil];
    if (!remove && (!config || !helperPath || !CNValidRequirement(authorization[@"client"]) ||
        !CNValidRequirement(authorization[@"helper"]))) return nil;
    NSDictionary *plist = @{@"Label":CNService, @"ProgramArguments":@[CNInstalledHelper],
        @"MachServices":@{CNService:@YES}, @"ProcessType":@"Background",
        @"KeepAlive":@{@"SuccessfulExit":@NO}, @"ThrottleInterval":@10};
    NSData *plistData = [NSPropertyListSerialization dataWithPropertyList:plist format:NSPropertyListXMLFormat_v1_0 options:0 error:nil];
    NSMutableString *script = [NSMutableString stringWithString:@"set -eu\numask 077\n"
        "export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n"
        "fail() { echo \"$1\" >&2; exit 1; }\n"
        "protected() { [ ! -L \"$1\" ] && [ \"$(stat -f %u \"$1\")\" = 0 ] && "
        "[ $((0$(stat -f %Lp \"$1\") & 022)) -eq 0 ]; }\n"];
    [script appendFormat:@"root=%@\ndir=%@\nplist=%@\nlabel=%@\n", quoted(CNRoot), quoted(CNDirectory), quoted(CNLaunchPlist), quoted(CNService)];
    [script appendString:@"[ \"$(id -u)\" = 0 ] || fail '需要管理员权限'\n"
        "for path in /Library /Library/LaunchDaemons \"$root\"; do [ -d \"$path\" ] && protected \"$path\" || fail '系统目录权限异常'; done\n"
        "for path in \"$dir\" \"$plist\"; do if [ -e \"$path\" ] || [ -L \"$path\" ]; then protected \"$path\" || fail '旧助手权限异常'; fi; done\n"
        "lock=\"$root/.clipnest-thermal-install.lock\"\n"
        "mkdir \"$lock\" || fail '另一个授权操作正在进行'\n"
        "stage=''\nstopped=0\nold_dir=0\nold_plist=0\nnew_dir=0\nnew_plist=0\ncomplete=0\n"
        "cleanup() {\n"
        " status=$?; trap - EXIT; set +e\n"
        " if [ \"$complete\" = 0 ]; then\n"
        "   if [ \"$new_plist\" = 1 ]; then /bin/launchctl bootout \"system/$label\" 2>/dev/null; /bin/rm -f \"$plist\"; fi\n"
        "   if [ \"$new_dir\" = 1 ]; then /bin/mv \"$dir\" \"$stage/failed-new\"; fi\n"
        "   if [ \"$old_dir\" = 1 ]; then /bin/mv \"$stage/old\" \"$dir\" || { echo '恢复旧助手失败' >&2; exit 1; }; fi\n"
        "   if [ \"$old_plist\" = 1 ]; then /bin/mv \"$stage/old.plist\" \"$plist\" || { echo '恢复旧服务失败' >&2; exit 1; }; fi\n"
        "   if [ \"$stopped\" = 1 ] && [ -f \"$plist\" ]; then /bin/launchctl bootstrap system \"$plist\" || status=1; fi\n"
        " fi\n"
        " if [ -n \"$stage\" ]; then /bin/rm -rf \"$stage\"; fi\n"
        " /bin/rmdir \"$lock\"; exit \"$status\"\n"
        "}\ntrap cleanup EXIT\n"
        "stage=$(mktemp -d \"$root/.clipnest-thermal.XXXXXXXX\")\n"];
    if (!remove) {
        [script appendFormat:@"src=%@\nclient=%@\nclientreq=%@\nhelperreq=%@\n",
            quoted(helperPath), quoted(authorization[@"path"]), quoted(authorization[@"client"]), quoted(authorization[@"helper"])];
        [script appendString:@"mkdir -m 755 \"$stage/new\"\n"
            "/usr/bin/install -o root -g wheel -m 755 \"$src\" \"$stage/new/ClipNestThermal\"\n"
            "/usr/bin/codesign --verify --strict --all-architectures -R \"=$helperreq\" \"$stage/new/ClipNestThermal\"\n"
            "/usr/bin/codesign --verify --strict --all-architectures -R \"=$clientreq\" \"$client\"\n"];
        [script appendFormat:@"printf '%%s' %@ | /usr/bin/base64 -D > \"$stage/new/authorization.json\"\n"
            "printf '%%s' %@ | /usr/bin/base64 -D > \"$stage/new.plist\"\n",
            quoted([config base64EncodedStringWithOptions:0]), quoted([plistData base64EncodedStringWithOptions:0])];
        [script appendString:@"/usr/sbin/chown root:wheel \"$stage/new\" \"$stage/new/authorization.json\" \"$stage/new.plist\"\n"
            "/bin/chmod 644 \"$stage/new/authorization.json\" \"$stage/new.plist\"\n"
            "/usr/bin/plutil -lint \"$stage/new.plist\"\n"];
    }
    [script appendString:@"if /bin/launchctl print \"system/$label\" >/dev/null 2>&1; then\n"
        " /bin/launchctl bootout \"system/$label\" || fail '无法停止旧助手'\n stopped=1\nfi\n"
        "if [ -e \"$dir/ownership.json\" ]; then fail '旧助手尚未确认恢复系统控制，请稍后重试'; fi\n"
        "if [ -e \"$dir\" ]; then [ -d \"$dir\" ] || fail '助手目录异常'; /bin/mv \"$dir\" \"$stage/old\"; old_dir=1; fi\n"
        "if [ -e \"$plist\" ]; then [ -f \"$plist\" ] || fail '助手服务文件异常'; /bin/mv \"$plist\" \"$stage/old.plist\"; old_plist=1; fi\n"];
    if (!remove) {
        [script appendString:@"/bin/mv \"$stage/new\" \"$dir\"; new_dir=1\n"
            "/bin/mv \"$stage/new.plist\" \"$plist\"; new_plist=1\n"
            "/bin/launchctl enable \"system/$label\"\n"
            "/bin/launchctl bootstrap system \"$plist\"\n"];
    }
    [script appendString:@"complete=1\n"];
    return script;
}

/// 使用系统提供的管理员对话框，只有用户主动授权后执行固定命令。密码不经过 ClipNest。
NSString *CNAuthorizeInstallation(NSDictionary *authorization, NSString *helperPath, BOOL remove) {
    NSString *command = CNInstallationCommand(authorization, helperPath, remove);
    if (!command) return @"无法生成温控助手安装命令";
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/osascript"];
    task.arguments = @[@"-e", @"on run argv\n do shell script (\"/bin/bash -c \" & quoted form of item 1 of argv) with administrator privileges\nend run", command];
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    task.standardError = pipe;
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) return error.localizedDescription;
    NSData *output = [pipe.fileHandleForReading readDataToEndOfFile];
    [task waitUntilExit];
    if (task.terminationStatus == 0) return nil;
    NSString *message = [[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
    return message.length ? message : @"温控助手安装或授权未完成";
}
#endif
