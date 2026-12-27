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

/// 苹果芯片的 CPU 裸片热点（TCMz）在系统热压力仍为标称时也会读到 95–110 °C，
/// 不能按 95 °C 上限判定过热；达到此值只视为异常读数，连续出现才交还系统。
static const double kTempLimit = 115;
/// 连续 3 次（约 6 秒）采样异常才交还系统，单次漏读或独显短暂休眠不改变控制。
static const NSUInteger kBadTicks = 3;
/// 连续 5 次（约 10 秒）零转速才判定风扇停转，给风扇从静止起转留出时间。
static const NSUInteger kStallTicks = 5;

@implementation CNFanPolicy {
    CNHardware *_device;
    NSUInteger _fanCount, _bad;
    NSUInteger _stalls[2];
    NSString *_badReason;
    BOOL _hadGPU, _hadSoC;
}

/// 构建空闲策略，此时不采样也不写硬件。
- (instancetype)initWithDevice:(CNHardware *)device {
    if ((self = [super init])) _device = device;
    return self;
}

/// 先校验整个策略。应用时严格检查当前采样，失败立即交还，不沿用旧策略。
- (BOOL)apply:(NSDictionary *)plan {
    if (_restoring || !validPlan(plan)) return NO;
    _plan = [plan copy];
    _error = nil;
    _fanCount = _bad = 0;
    _badReason = nil;
    _stalls[0] = _stalls[1] = 0;
    _hadGPU = _hadSoC = NO;
    [self update:NSProcessInfo.processInfo.thermalState strict:YES];
    return _plan != nil;
}

/// 检查一份采样是否完整可用，*peak 返回用于调速的峰值温度。
- (NSString *)checkSnapshot:(NSDictionary *)snapshot rows:(NSArray *)rows peak:(double *)peak {
    NSArray *fans = snapshot[@"fans"];
    double cpu = [snapshot[@"cpu"] doubleValue], gpu = [snapshot[@"gpu"] doubleValue], soc = [snapshot[@"soc"] doubleValue];
    BOOL knownCPU = snapshot[@"cpu"] && cpu > 0 && cpu < kTempLimit;
    BOOL knownGPU = snapshot[@"gpu"] && gpu > 0 && gpu < kTempLimit;
    BOOL knownSoC = snapshot[@"soc"] && soc > 0 && soc < kTempLimit;
    if (peak) *peak = fmax(knownCPU ? cpu : 0, fmax(knownGPU ? gpu : 0, knownSoC ? soc : 0));
    if (!knownCPU || (_hadGPU && !knownGPU) || (_hadSoC && !knownSoC)) return @"温度读数异常或探头丢失";
    if (![fans isKindOfClass:NSArray.class] || !fans.count || fans.count > 2 ||
        (rows.count != 1 && rows.count != fans.count) || (_fanCount && fans.count != _fanCount))
        return @"风扇数量和策略不匹配";
    for (NSDictionary *fan in fans) {
        if (![fan isKindOfClass:NSDictionary.class] || !fan[@"rpm"] || !fan[@"manual"] || !fan[@"min"] || !fan[@"max"] ||
            [fan[@"min"] intValue] >= [fan[@"max"] intValue]) return @"无法确认风扇状态或转速范围";
    }
    return nil;
}

/// 更新目标转速。strict 时一次异常即交还；轮询时连续异常才交还，异常期间维持上一轮目标。
- (void)update:(NSProcessInfoThermalState)pressure strict:(BOOL)strict {
    if (_restoring) { [self releaseWithReason:_error]; return; }
    if (!_plan) return;
    if (pressure >= NSProcessInfoThermalStateCritical) { [self releaseWithReason:@"系统热压力达到临界"]; return; }
    NSDictionary *snapshot = _device.snapshot;
    NSArray *rows = _plan[@"rows"], *fans = snapshot[@"fans"];
    double peak = 0;
    NSString *reason = [self checkSnapshot:snapshot rows:rows peak:&peak];
    if (reason) {
        if (strict) { [self releaseWithReason:reason]; return; }
        if (!_bad) _badReason = reason;
        if (++_bad >= kBadTicks) [self releaseWithReason:_badReason];
        return;
    }
    _bad = 0;
    _badReason = nil;
    _fanCount = fans.count;
    _hadGPU = snapshot[@"gpu"] != nil;
    _hadSoC = snapshot[@"soc"] != nil;
    for (NSUInteger i = 0; i < fans.count; i++) {
        _stalls[i] = [fans[i][@"rpm"] intValue] == 0 ? _stalls[i] + 1 : 0;
        if (_stalls[i] >= kStallTicks) { [self releaseWithReason:@"风扇未响应"]; return; }
    }
    // 热压力严重时保持接管并把曲线下限抬到最高档，而不是交还给可能转得更慢的系统自动策略。
    if (pressure >= NSProcessInfoThermalStateSerious) peak = fmax(peak, 90);
    for (NSUInteger i = 0; i < fans.count; i++) {
        int rpm = rpmFor(rows[rows.count == 1 ? 0 : i], peak, fans[i]);
        if (![_device drive:i rpm:rpm]) { [self releaseWithReason:@"风扇已被占用或设备拒绝调速"]; return; }
    }
}

/// 轮询入口：单次采样抖动不立即撤销整组控制。
- (void)tick:(NSProcessInfoThermalState)pressure {
    [self update:pressure strict:NO];
}

/// 先撤销策略再恢复硬件，休眠唤醒后也不会自动重启旧策略。
- (void)releaseWithReason:(NSString *)reason {
    if (reason && !_restoring) NSLog(@"交还系统风扇控制：%@", reason);
    _plan = nil;
    _error = reason;
    _fanCount = _bad = 0;
    _badReason = nil;
    _stalls[0] = _stalls[1] = 0;
    _hadGPU = _hadSoC = NO;
    _restoring = ![_device restore];
}
@end
