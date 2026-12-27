#import "Thermal.h"

/// 只在助手的主队列调用，策略和硬件所有权随会话结束销毁。
@interface CNFanPolicy : NSObject
@property(nonatomic, readonly) NSDictionary *plan;
@property(nonatomic, readonly) NSString *error;
@property(nonatomic, readonly) BOOL restoring;
/// 接受真实设备或隔离测试替身。
- (instancetype)initWithDevice:(CNHardware *)device;
/// 验证各风扇百分比或四个温度节点，非法请求不得改变正在执行的策略。
- (BOOL)apply:(NSDictionary *)plan;
/// 根据温度和热压力更新目标转速：高温下限带 3 °C 回差、降速限幅，单调采样抖动可容忍，持续异常或停转时停止接管。
- (void)tick:(NSProcessInfoThermalState)pressure;
/// 停止当前策略并回读系统模式。释放失败须保留重试状态。
- (void)releaseWithReason:(NSString *)reason;
@end
