#import "FanPolicy.h"

/// 每个手动档位一个百分比，曲线在 45、60、75、90 °C 四个节点间单调递增。
static BOOL validPlan(NSDictionary *plan) {
    if (![plan isKindOfClass:NSDictionary.class]) return NO;
    BOOL manual = [@"manual" isEqual:plan[@"mode"]];
    if (!manual && ![@"curve" isEqual:plan[@"mode"]]) return NO;
    NSArray *rows = plan[@"rows"];
    if (![rows isKindOfClass:NSArray.class] || !rows.count || rows.count > 2) return NO;
    for (NSArray *row in rows) {
        if (![row isKindOfClass:NSArray.class] || row.count != (manual ? 1 : 4)) return NO;
        int last = 0;
        for (NSNumber *point in row) {
            if (![point isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)point) == CFBooleanGetTypeID()
                || !(point.doubleValue >= last && point.doubleValue <= 100 && point.doubleValue == point.intValue)) return NO;
            last = point.intValue;
        }
    }
    return YES;
}

/// 联动时使用相同百分比，按每个风扇的实际范围换算。热负载增大时强制抬高下限。
static int rpmFor(NSArray *row, double temp, NSDictionary *fan) {
    double x = fmin(3, fmax(0, (temp - 45) / 15));
    double value = row.count == 1 ? [row[0] doubleValue] :
        [row[(int)floor(x)] doubleValue] * (1 - (x-floor(x))) + [row[(int)ceil(x)] doubleValue] * (x-floor(x));
    double floorPercent = temp >= 90 ? 100 : temp >= 85 ? 80 : temp >= 75 ? 50 : 0;
    double min = [fan[@"min"] doubleValue], max = [fan[@"max"] doubleValue];
    return (int)round(min + (max - min) * fmax(value, floorPercent) / 100);
}

@implementation CNFanPolicy {
    CNHardware *_device;
    NSUInteger _fanCount;
    NSUInteger _stalls[2];
    BOOL _hadGPU, _hadSoC;
}

/// 构建空闲策略，此时不采样也不写硬件。
- (instancetype)initWithDevice:(CNHardware *)device {
    if ((self = [super init])) _device = device;
    return self;
}

/// 先校验整个策略。启动时和稳态使用同一保护路径。
- (BOOL)apply:(NSDictionary *)plan {
    if (_restoring || !validPlan(plan)) return NO;
    _plan = [plan copy];
    _error = nil;
    [self tick:NSProcessInfo.processInfo.thermalState];
    return _plan != nil;
}

/// 温度异常、风扇数量变化、停转或部分写入失败时撤销整组控制，防止只接管一侧。
- (void)tick:(NSProcessInfoThermalState)pressure {
    if (_restoring) { [self releaseWithReason:_error]; return; }
    if (!_plan) return;
    NSDictionary *snapshot = _device.snapshot;
    NSArray *fans = snapshot[@"fans"], *rows = _plan[@"rows"];
    double peak = fmax([snapshot[@"cpu"] doubleValue], fmax([snapshot[@"gpu"] doubleValue], [snapshot[@"soc"] doubleValue]));
    NSString *reason = nil;
    if (!(snapshot[@"cpu"] && peak > 0 && peak < 95) || pressure >= NSProcessInfoThermalStateSerious ||
        (_hadGPU && !snapshot[@"gpu"]) || (_hadSoC && !snapshot[@"soc"]))
        reason = @"温度不可用、温度过高或系统热压力过大";
    else if (!fans.count || fans.count > 2 || (rows.count != 1 && rows.count != fans.count) ||
             (_fanCount && fans.count != _fanCount)) reason = @"风扇数量和策略不匹配";
    if (reason) { [self releaseWithReason:reason]; return; }
    _fanCount = fans.count;
    _hadGPU = snapshot[@"gpu"] != nil;
    _hadSoC = snapshot[@"soc"] != nil;
    for (NSUInteger i = 0; i < fans.count; i++) {
        NSDictionary *fan = fans[i];
        if (!fan[@"rpm"] || !fan[@"manual"] || !fan[@"min"] || !fan[@"max"] ||
            [fan[@"min"] intValue] >= [fan[@"max"] intValue]) {
            [self releaseWithReason:@"无法确认风扇状态或转速范围"]; return;
        }
        _stalls[i] = [fan[@"rpm"] intValue] == 0 ? _stalls[i] + 1 : 0;
        if (_stalls[i] >= 3) { [self releaseWithReason:@"风扇未响应"]; return; }
    }
    for (NSUInteger i = 0; i < fans.count; i++) {
        int rpm = rpmFor(rows[rows.count == 1 ? 0 : i], peak, fans[i]);
        if (![_device drive:i rpm:rpm]) {
            [self releaseWithReason:@"风扇已被占用或设备拒绝调速"]; return;
        }
    }
}

/// 先撤销策略再恢复硬件，休眠唤醒后也不会自动重启旧策略。
- (void)releaseWithReason:(NSString *)reason {
    _plan = nil;
    _error = reason;
    _fanCount = _stalls[0] = _stalls[1] = 0;
    _hadGPU = _hadSoC = NO;
    _restoring = ![_device restore];
}
@end
