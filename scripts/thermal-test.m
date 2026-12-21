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

/// 验证策略边界、联动与独立控制、温升保护以及退出和休眠共用的恢复路径。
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
        [control tick:NSProcessInfoThermalStateSerious];
        assert(!control.plan && d.restores == 1);
        d.rejectSecond = d.rejectRestore = YES;
        assert(![control apply:linked] && control.restoring && !control.plan);
        assert(![control apply:independent]);
        d.rejectRestore = d.rejectSecond = NO;
        [control tick:NSProcessInfoThermalStateNominal];
        assert(!control.restoring && d.restores == 3);
        assert([control apply:linked]);
        d.sample = @{@"fans":@[left,right],@"cpu":@55};
        [control tick:NSProcessInfoThermalStateNominal];
        assert(!control.plan && d.restores == 4);
        d.sample = @{@"fans":@[left],@"cpu":@58};
        assert(![control apply:independent]);
        assert([control apply:linked]);
        [control releaseWithReason:nil];
        NSUInteger afterRelease = d.targets.count;
        [control tick:NSProcessInfoThermalStateNominal];
        assert(d.targets.count == afterRelease && !control.plan);
        for (NSDictionary *sample in @[@{@"fans":@[],@"cpu":@58}, @{@"fans":@[left]}, @{@"fans":@[left],@"cpu":@96}, @{}]) {
            d.sample = sample;
            assert(![control apply:linked] && d.targets.count == afterRelease);
        }
        puts("通过：虚构双风扇、曲线、越界、热保护、部分失败、释放与重试");
    }
}
