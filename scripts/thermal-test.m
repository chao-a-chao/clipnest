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

/// 验证策略边界、联动与独立控制、热点温度与热压力保护、采样抖动容忍以及退出和休眠共用的恢复路径。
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
        puts("通过：虚构双风扇、曲线、越界、热点温度、热压力、采样抖动、部分失败、释放与重试");
    }
}
