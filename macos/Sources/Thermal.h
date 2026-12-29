#import <Foundation/Foundation.h>

#define CNService @"app.clipnest.mac.thermal"
#define CNHelper @"app.clipnest.mac.thermal.helper"

/// 温控助手源码修订号，由构建脚本（helper-revision.sh）同时传给助手与客户端；
/// 单独编译测试等未提供时视为未知，客户端会要求重新授权同步。
#ifndef CN_HELPER_REVISION
#define CN_HELPER_REVISION "unknown"
#endif

// 仅传递温控策略和结果，不接受来自 WebView 的寄存器、文件名或系统命令。
@protocol CNThermalService
- (void)request:(NSData *)message reply:(void (^)(NSData *))reply;
@end

@interface CNHardware : NSObject
/// 读取当前温度、风扇转速与硬件范围。无读数的字段不填零。
- (NSDictionary *)snapshot;
#ifdef CN_HELPER
/// 绑定 root 恢复记录，验证记录内的模式寄存器后才允许控制。
- (BOOL)useJournal:(NSString *)path;
/// 对单个风扇启用或更新目标转速，拒绝未知格式和其他程序占用的风扇。
- (BOOL)drive:(NSUInteger)index rpm:(int)rpm;
/// 尝试释放每个已接管的风扇，只有全部回读自动模式时才返回成功。
- (BOOL)restore;
#endif
@end
