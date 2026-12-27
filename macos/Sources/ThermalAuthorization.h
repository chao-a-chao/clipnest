#import <Foundation/Foundation.h>

#define CNRoot @"/Library/PrivilegedHelperTools"
#define CNInstallLock CNRoot @"/.clipnest-thermal-install.lock"
#define CNDirectory CNRoot @"/app.clipnest.mac.thermal"
#define CNInstalledHelper CNDirectory @"/ClipNestThermal"
#define CNConfig CNDirectory @"/authorization.json"
#define CNJournal CNDirectory @"/ownership.json"
#define CNLaunchPlist @"/Library/LaunchDaemons/app.clipnest.mac.thermal.plist"

/// 读取有效签名：证书签名时绑定证书与标识，ad-hoc 签名时绑定各架构的代码哈希。
NSString *CNCodeRequirement(NSURL *url, NSString *identifier);
/// 读取已校验二进制的代码哈希（cdhash），随二进制内容变化，用于识别已安装的旧助手。
NSString *CNCodeHash(NSURL *url, NSString *identifier);
/// 只接受 root 所有且普通用户不可写的安装目录和授权记录。
NSDictionary *CNInstalledAuthorization(void);
/// 校验配置中的要求，供 XPC 连接在消息层验证身份。
BOOL CNValidRequirement(NSString *requirement);
/// 验证进程的实际路径及当前运行代码的签名。
BOOL CNMatchesProcess(pid_t pid, NSString *path, NSString *requirement);
/// 生成仅包含固定安装、更新或移除操作的管理员命令，参数从已签名应用取得。
NSString *CNInstallationCommand(NSDictionary *authorization, NSString *helperPath, BOOL remove);
/// 通过系统管理员授权窗口执行安装操作。
NSString *CNAuthorizeInstallation(NSDictionary *authorization, NSString *helperPath, BOOL remove);
