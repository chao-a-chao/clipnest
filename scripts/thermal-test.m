// 隔离测试不链接 IOKit，不加载真实的 CNHardware 实现，也不发起服务注册或 XPC 连接。
#import "FanPolicy.h"
#import <assert.h>

@implementation CNHardware
/// 策略测试不读取真实恢复记录。
- (BOOL)useJournal:(NSString *)path { abort(); }
/// 验证测试替身必须重写全部硬件方法。
- (NSDictionary *)snapshot { abort(); }
/// 未替换写入方法时立即中止测试。
- (BOOL)drive:(NSUInteger)index rpm:(int)rpm { abort(); }
/// 未替换恢复方法时立即中止测试。
- (BOOL)restore { abort(); }
@end

@interface FakeDevice : CNHardware
@property(nonatomic) NSDictionary *sample;
@property(nonatomic) NSMutableArray *targets;
@property(nonatomic) BOOL rejectSecond, rejectRestore;
@property(nonatomic) int restores;
@end
@implementation FakeDevice
/// 只返回虚构探头数据。
- (NSDictionary *)snapshot { return _sample; }
/// 模拟第二个风扇写入失败，记录实际请求的目标。
- (BOOL)drive:(NSUInteger)index rpm:(int)rpm {
    [_targets addObject:@(rpm)];
    return !(index == 1 && _rejectSecond);
}
/// 模拟系统模式恢复失败和后续重试。
- (BOOL)restore { _restores++; return !_rejectRestore; }
@end

/// 单风扇回读采样（最低 1000、最高 5000 RPM），用于验证回差、降速斜率和低速检测。
static NSDictionary *reading(double cpu, int rpm) {
    return @{@"fans":@[@{@"min":@1000,@"max":@5000,@"rpm":@(rpm),@"manual":@NO}],@"cpu":@(cpu)};
}

/// 验证策略边界、联动与独立控制、热点温度、热压力保护、回差与降速平滑、停转与低速检测、采样抖动容忍以及退出和休眠共用的恢复路径。
int main(void) {
    @autoreleasepool {
        NSDictionary *left = @{@"min":@1000,@"max":@5000,@"rpm":@1500,@"manual":@NO};
        NSDictionary *right = @{@"min":@1200,@"max":@4200,@"rpm":@1700,@"manual":@NO};
        FakeDevice *d = [FakeDevice new];
        d.sample = @{@"fans":@[left,right],@"cpu":@55,@"gpu":@60};
        d.targets = [NSMutableArray array];
        CNFanPolicy *control = [[CNFanPolicy alloc] initWithDevice:d];
        NSDictionary *linked = @{@"mode":@"manual",@"rows":@[@[@50]]};
        NSDictionary *independent = @{@"mode":@"manual",@"rows":@[@[@25],@[@80]]};
        NSDictionary *curve = @{@"mode":@"curve",@"rows":@[@[@10,@20,@60,@100],@[@10,@40,@75,@100]]};
        for (id rows in @[@[], @[@[@101]], @[@[@(-1)]], @[@[@YES]], @[@[@"x"]], @[@[@0.1]], @[@[@5],@[@5],@[@5]]]) {
            assert((![control apply:@{@"mode":@"manual",@"rows":rows}]));
        }
        assert((![control apply:@{@"mode":@"curve",@"rows":@[@[@10,@80,@50,@90]]}]));
        assert(!d.targets.count);
        assert([control apply:linked]);
        assert(([d.targets isEqual:@[@3000,@2700]]));
        [d.targets removeAllObjects];
        assert([control apply:independent]);
        assert(([d.targets isEqual:@[@2000,@3600]]));
        [d.targets removeAllObjects];
        assert([control apply:curve]);
        assert(([d.targets isEqual:@[@1800,@2400]]));
        d.sample = @{@"fans":@[left,right],@"cpu":@67.5,@"gpu":@60};
        [control tick:NSProcessInfoThermalStateNominal];
        assert([d.targets.lastObject intValue] == 2925);
        d.sample = @{@"fans":@[left,right],@"cpu":@90,@"gpu":@60};
        [control tick:NSProcessInfoThermalStateNominal];
        assert([d.targets.lastObject intValue] == 4200);
        // 苹果芯片 CPU 裸片热点在标称热压力下可超过 100 °C：曲线应保持接管并满转，不能交还系统。
        d.sample = @{@"fans":@[left,right],@"cpu":@92,@"gpu":@60,@"soc":@101};
        [control tick:NSProcessInfoThermalStateNominal];
        assert(control.plan && d.restores == 0 && [d.targets.lastObject intValue] == 4200);
        // 热压力严重时仍保持接管并强制满转，只有临界时才交还系统。
        [d.targets removeAllObjects];
        d.sample = @{@"fans":@[left,right],@"cpu":@55,@"gpu":@60,@"soc":@70};
        [control tick:NSProcessInfoThermalStateSerious];
        assert(control.plan && d.restores == 0 && ([d.targets isEqual:@[@5000,@4200]]));
        [control tick:NSProcessInfoThermalStateCritical];
        assert(!control.plan && d.restores == 1);
        // 写入失败后保留恢复重试状态，恢复成功前拒绝任何新策略。
        d.rejectSecond = d.rejectRestore = YES;
        assert(![control apply:linked] && control.restoring && !control.plan);
        assert(![control apply:independent]);
        d.rejectRestore = d.rejectSecond = NO;
        [control tick:NSProcessInfoThermalStateNominal];
        assert(!control.restoring && d.restores == 3);
        assert([control apply:linked]);
        // 单次探头缺失或 SMC 漏读只跳过这一轮，连续三次异常才恢复系统控制。
        d.sample = @{@"fans":@[left,right],@"cpu":@55,@"soc":@70};
        [control tick:NSProcessInfoThermalStateNominal];
        [control tick:NSProcessInfoThermalStateNominal];
        assert(control.plan && d.restores == 3);
        d.sample = @{@"fans":@[left,right],@"cpu":@55,@"gpu":@60,@"soc":@70};
        [control tick:NSProcessInfoThermalStateNominal];
        assert(control.plan && !control.error && d.restores == 3);
        for (int i = 0; i < 3; i++) {
            d.sample = @{@"fans":@[left,right],@"cpu":@55,@"soc":@70};
            [control tick:NSProcessInfoThermalStateNominal];
            assert((i < 2) == (control.plan != nil));
        }
        assert(d.restores == 4);
        // 策略与实际风扇数量不符时应用即失败，不等待轮询。
        d.sample = @{@"fans":@[left],@"cpu":@58};
        assert(![control apply:independent]);
        assert([control apply:linked]);
        [control releaseWithReason:nil];
        NSUInteger afterRelease = d.targets.count;
        [control tick:NSProcessInfoThermalStateNominal];
        assert(d.targets.count == afterRelease && !control.plan);
        // 异常读数不会启用策略。
        for (NSDictionary *sample in @[@{@"fans":@[],@"cpu":@58}, @{@"fans":@[left]}, @{@"fans":@[left],@"cpu":@120}, @{}]) {
            d.sample = sample;
            assert(![control apply:linked] && d.targets.count == afterRelease);
        }
        // 风扇从静止起转允许短暂零转速，连续五次才判定停转。
        NSDictionary *stopped = @{@"min":@1000,@"max":@5000,@"rpm":@0,@"manual":@YES};
        d.sample = @{@"fans":@[stopped],@"cpu":@58};
        [d.targets removeAllObjects];
        assert([control apply:linked]);
        for (int i = 0; i < 3; i++) {
            [control tick:NSProcessInfoThermalStateNominal];
            assert(control.plan);
        }
        [control tick:NSProcessInfoThermalStateNominal];
        assert(!control.plan && d.targets.count == 4);

        // 高温下限带 3 °C 回差：升温升档立即生效，降温需低于当前档阈值 3 °C 才逐档回落，降速每轮最多量程的 10%。
        NSDictionary *zero = @{@"mode":@"manual",@"rows":@[@[@0]]};
        FakeDevice *h = [FakeDevice new];
        h.targets = [NSMutableArray array];
        h.sample = reading(74, 1000);
        CNFanPolicy *floor = [[CNFanPolicy alloc] initWithDevice:h];
        assert([floor apply:zero] && [h.targets.lastObject intValue] == 1000);
        h.sample = reading(75, 1000);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert(floor.plan && [h.targets.lastObject intValue] == 3000);
        for (NSNumber *temp in @[@74, @73, @72.1]) {
            h.sample = reading(temp.doubleValue, 3000);
            [floor tick:NSProcessInfoThermalStateNominal];
            assert(floor.plan && [h.targets.lastObject intValue] == 3000);
        }
        // 低于 72 °C（75 - 3）后逐轮降速：3000 → 2600 → 2200 → 1800 → 1400 → 1000（每轮 400 RPM）。
        int falls[] = {2600, 2200, 1800, 1400, 1000};
        int previous = 3000;
        for (int i = 0; i < 5; i++) {
            h.sample = reading(71.9, previous);
            [floor tick:NSProcessInfoThermalStateNominal];
            assert(floor.plan && [h.targets.lastObject intValue] == falls[i]);
            previous = falls[i];
        }
        // 86 °C 直接升到 80% 档（4200），84 °C 仍在 85 °C 阈值回差内保持 80%；低于 82 °C 才回落到 50% 档并开始限速。
        h.sample = reading(86, 1000);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert([h.targets.lastObject intValue] == 4200);
        h.sample = reading(84, 4200);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert([h.targets.lastObject intValue] == 4200);
        h.sample = reading(81.9, 4200);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert([h.targets.lastObject intValue] == 3800);
        h.sample = reading(81, 3800);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert([h.targets.lastObject intValue] == 3400);
        h.sample = reading(86, 3400);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert([h.targets.lastObject intValue] == 4200);
        // 90 °C 满转档同样带 3 °C 回差（87 °C 保持，低于 87 °C 才回落）。
        h.sample = reading(90, 4200);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert([h.targets.lastObject intValue] == 5000);
        for (NSNumber *temp in @[@89, @87]) {
            h.sample = reading(temp.doubleValue, 5000);
            [floor tick:NSProcessInfoThermalStateNominal];
            assert([h.targets.lastObject intValue] == 5000);
        }
        h.sample = reading(86.9, 5000);
        [floor tick:NSProcessInfoThermalStateNominal];
        assert([h.targets.lastObject intValue] == 4600);

        // 热压力严重时保持接管并立即满转；回落为标称后逐轮降速，不会从满转直接跌到曲线值。
        FakeDevice *f = [FakeDevice new];
        f.targets = [NSMutableArray array];
        f.sample = reading(55, 1000);
        CNFanPolicy *force = [[CNFanPolicy alloc] initWithDevice:f];
        assert([force apply:zero] && [f.targets.lastObject intValue] == 1000);
        f.sample = reading(55, 1000);
        [force tick:NSProcessInfoThermalStateSerious];
        assert(force.plan && [f.targets.lastObject intValue] == 5000);
        previous = 5000;
        for (int i = 0; i < 12; i++) {
            f.sample = reading(55, previous);
            [force tick:NSProcessInfoThermalStateNominal];
            int now = [f.targets.lastObject intValue];
            assert(force.plan && now >= 1000 && now <= previous && previous - now <= 400);
            previous = now;
        }
        assert(previous == 1000 && !f.restores);

        // 曲线自身降速也受斜率限制；升温立即生效。
        FakeDevice *c = [FakeDevice new];
        c.targets = [NSMutableArray array];
        c.sample = reading(74, 1800);
        CNFanPolicy *shaped = [[CNFanPolicy alloc] initWithDevice:c];
        NSDictionary *singleCurve = @{@"mode":@"curve",@"rows":@[@[@10,@20,@60,@100]]};
        assert([shaped apply:singleCurve] && [c.targets.lastObject intValue] == 3293);
        int steps[] = {2893, 2493, 2093, 1800, 1800};
        previous = 3293;
        for (int i = 0; i < 5; i++) {
            c.sample = reading(60, previous);
            [shaped tick:NSProcessInfoThermalStateNominal];
            assert(shaped.plan && [c.targets.lastObject intValue] == steps[i]);
            previous = steps[i];
        }
        c.sample = reading(74, 1800);
        [shaped tick:NSProcessInfoThermalStateNominal];
        assert([c.targets.lastObject intValue] == 3293);

        // 回读持续明显低于目标（不足目标 75%）也判为未达标：短暂滞后自行恢复，计数清零，连续 5 次才交还。
        NSDictionary *manual60 = @{@"mode":@"manual",@"rows":@[@[@60]]};
        FakeDevice *s = [FakeDevice new];
        s.targets = [NSMutableArray array];
        s.sample = reading(55, 1000);
        CNFanPolicy *speed = [[CNFanPolicy alloc] initWithDevice:s];
        assert([speed apply:manual60] && [s.targets.lastObject intValue] == 3400);
        [s.targets removeAllObjects];
        for (int i = 0; i < 2; i++) {
            s.sample = reading(55, 1000);
            [speed tick:NSProcessInfoThermalStateNominal];
            assert(speed.plan && s.targets.count == (NSUInteger)i + 1);
        }
        s.sample = reading(55, 2600);
        [speed tick:NSProcessInfoThermalStateNominal];
        assert(speed.plan && s.targets.count == 3);
        for (int i = 0; i < 4; i++) {
            s.sample = reading(55, 1000);
            [speed tick:NSProcessInfoThermalStateNominal];
            assert(speed.plan && s.targets.count == 4 + (NSUInteger)i);
        }
        s.sample = reading(55, 1000);
        [speed tick:NSProcessInfoThermalStateNominal];
        assert(!speed.plan && !speed.restoring && s.targets.count == 7 && [speed.error containsString:@"未达到目标"]);
        // 回读低于硬件最低转速同样触发未达标检测。
        FakeDevice *under = [FakeDevice new];
        under.targets = [NSMutableArray array];
        under.sample = reading(55, 900);
        CNFanPolicy *low = [[CNFanPolicy alloc] initWithDevice:under];
        assert([low apply:manual60]);
        for (int i = 0; i < 4; i++) {
            under.sample = reading(55, 900);
            [low tick:NSProcessInfoThermalStateNominal];
            assert(low.plan);
        }
        under.sample = reading(55, 900);
        [low tick:NSProcessInfoThermalStateNominal];
        assert(!low.plan && under.restores == 1 && [low.error containsString:@"未达到目标"]);
        // 目标不高于最低转速时（零点档位）不按低速判定交还。
        FakeDevice *rest = [FakeDevice new];
        rest.targets = [NSMutableArray array];
        rest.sample = reading(55, 1000);
        CNFanPolicy *quiet = [[CNFanPolicy alloc] initWithDevice:rest];
        assert([quiet apply:zero]);
        for (int i = 0; i < 8; i++) {
            rest.sample = reading(55, 1000);
            [quiet tick:NSProcessInfoThermalStateNominal];
            assert(quiet.plan && rest.restores == 0);
        }
        puts("通过：虚构双风扇、曲线、越界、热点温度、热压力、回差、降速平滑、停转与低速检测、采样抖动、部分失败、释放与重试");
    }
}
