#import "Thermal.h"
#import <IOKit/IOKitLib.h>
#import <Security/Security.h>

// AppleSMC 用户客户端的结构体 ABI，预留版本、功率限制和对齐字段。
typedef struct {
    uint32_t key;
    uint8_t reserved[24];
    uint32_t size, type;
    uint8_t attrs, padding[3], result, status, command;
    uint32_t index;
    uint8_t data[32];
} Packet;
_Static_assert(sizeof(Packet) == 80 && offsetof(Packet, data) == 48, "SMC ABI");

/// 按固件报告的数据格式解码，缺失、异常或不支持的格式返回 NaN。
static float number(Packet p) {
    if (p.size == 4 && p.type == 'flt ') {
        float value;
        memcpy(&value, p.data, 4);
        return isfinite(value) ? value : NAN;
    }
    if (p.size == 2) {
        uint16_t value = p.data[0] * 256 + p.data[1];
        if (p.type == 'sp78') return (int16_t)value / 256.f;
        if (p.type == 'fpe2') return value / 4.f;
    }
    if (p.size == 1 && p.type == 'ui8 ') return p.data[0];
    return NAN;
}

@implementation CNHardware {
    io_connect_t _port;
#ifdef CN_HELPER
    uint32_t _owned[2];
    NSString *_journal;
#endif
}

/// 每个采样会话独占一个 IOKit 连接，连接失败由上层显示不可用。
- (instancetype)init {
    if (!(self = [super init])) return nil;
    io_service_t smc = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSMC"));
    if (!smc) return nil;
    kern_return_t result = IOServiceOpen(smc, mach_task_self(), 0, &_port);
    IOObjectRelease(smc);
    return result == KERN_SUCCESS ? self : nil;
}

/// 采样对象释放时关闭连接。
- (void)dealloc {
    if (_port) IOServiceClose(_port);
}

/// 同时校验 IOKit、固件返回码和输出长度，拒绝把失败读数当作零。
- (BOOL)send:(Packet)input output:(Packet *)output {
    size_t size = sizeof(Packet);
    return IOConnectCallStructMethod(_port, 2, &input, sizeof(input), output, &size) == KERN_SUCCESS
        && size == sizeof(Packet) && output->result == 0;
}

/// 先读取键类型和长度，随后按真实长度读取内容。
- (Packet)read:(uint32_t)key {
    Packet info = {0}, value = {0};
    if (![self send:(Packet){.key=key, .command=9} output:&info] || !info.size || info.size>32 ||
        ![self send:(Packet){.key=key, .size=info.size, .command=5} output:&value]) return (Packet){0};
    value.size = info.size;
    value.type = info.type;
    value.key = key;
    return value;
}

/// 首次采样只缓存探头键名。新机型同类探头的尾码会变化，不按特定芯片的固定编号猜测。
- (NSDictionary *)sensors {
    static NSDictionary *catalog;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSMutableArray *cpu = [@[@((uint32_t)'TC0P'), @((uint32_t)'TC0D')] mutableCopy];
        NSMutableArray *gpu = [@[@((uint32_t)'TG0P'), @((uint32_t)'TG0D')] mutableCopy];
        Packet count = [self read:'#KEY'];
        uint32_t total = count.size == 4 ? OSReadBigInt32(count.data, 0) : 0;
        for (uint32_t i = 0; i < MIN(total, 12000u); i++) {
            Packet key = {0};
            if (![self send:(Packet){.index=i, .command=8} output:&key]) continue;
            uint32_t prefix = key.key & 0xffff0000;
            if (prefix == ('Tp00' & 0xffff0000) || prefix == ('Te00' & 0xffff0000)) [cpu addObject:@(key.key)];
            if (prefix == ('Tg00' & 0xffff0000)) [gpu addObject:@(key.key)];
        }
        if (cpu.count == 2) [cpu addObjectsFromArray:@[@((uint32_t)'Tp01'), @((uint32_t)'Tp05'), @((uint32_t)'Tp09'), @((uint32_t)'Tp0f')]];
        if (gpu.count == 2) [gpu addObjectsFromArray:@[@((uint32_t)'Tg01'), @((uint32_t)'Tg0f'), @((uint32_t)'Tg0e'), @((uint32_t)'Tg05')]];
        catalog = @{@"cpu":cpu, @"gpu":gpu, @"battery":@[@((uint32_t)'TB0T'), @((uint32_t)'TB1T'), @((uint32_t)'TB2T')],
                    @"soc":@[@((uint32_t)'TCMb'), @((uint32_t)'TCMz')]};
    });
    return catalog;
}

/// 各组取最高有效温度。读取失败与无风扇机型分别表示，不用其他探头补缺。
- (NSDictionary *)snapshot {
    NSMutableDictionary *data = [NSMutableDictionary dictionary];
    NSDictionary *sensors = self.sensors;
    for (NSString *group in sensors) {
        float peak = NAN;
        for (NSNumber *key in sensors[group]) {
            float t = number([self read:key.unsignedIntValue]);
            if (t > 0 && t < 150) peak = fmaxf(peak, t);
        }
        if (isfinite(peak)) data[group] = @(peak);
    }
    float count = number([self read:'FNum']);
    if (!(count >= 0 && count <= 9 && count == floorf(count))) return data;
    NSMutableArray *fans = [NSMutableArray array];
    for (int i = 0; i < count; i++) {
        uint32_t offset = i << 16;
        NSMutableDictionary *fan = [NSMutableDictionary dictionary];
        float rpm = number([self read:'F0Ac'+offset]);
        float min = number([self read:'F0Mn'+offset]), max = number([self read:'F0Mx'+offset]);
        float mode = number([self read:'F0Md'+offset]);
        if (!isfinite(mode)) mode = number([self read:'F0md'+offset]);
        if (rpm >= 0 && rpm < 30000) fan[@"rpm"] = @(roundf(rpm));
        if (min >= 0 && max > min && max < 30000) {
            fan[@"min"] = @(ceilf(min));
            fan[@"max"] = @(floorf(max));
        }
        if (mode == 0 || mode == 1) fan[@"manual"] = [NSNumber numberWithBool:mode == 1];
        [fans addObject:fan];
    }
    data[@"fans"] = fans;
    return data;
}

#ifdef CN_HELPER
/// 从 root 所有的恢复记录读取此前接管的键。重启后必须先恢复系统，才可能开启新策略。
- (BOOL)useJournal:(NSString *)path {
    _journal = [path copy];
    if (![NSFileManager.defaultManager fileExistsAtPath:path]) return YES;
    NSData *data = [NSData dataWithContentsOfFile:path];
    id keys = data.length && data.length < 128 ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![keys isKindOfClass:NSArray.class] || [keys count] != 2) return NO;
    for (int i=0; i<2; i++) {
        if (![keys[i] isKindOfClass:NSNumber.class]) return NO;
        uint32_t key = [keys[i] unsignedIntValue], offset = i << 16;
        if (key != 0 && key != 'F0Md'+offset && key != 'F0md'+offset) return NO;
        _owned[i] = key;
    }
    return YES;
}

/// 接管前持久化所有权，恢复后移除记录。临时测试设备不使用磁盘记录。
- (BOOL)saveOwnership {
    if (!_journal) return YES;
    if (!_owned[0] && !_owned[1]) {
        if (![NSFileManager.defaultManager fileExistsAtPath:_journal]) return YES;
        return [NSFileManager.defaultManager removeItemAtPath:_journal error:nil];
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:@[@(_owned[0]), @(_owned[1])] options:0 error:nil];
    return [data writeToFile:_journal options:NSDataWritingAtomic error:nil];
}

/// 写入一条已从设备读取的模式或目标值，只接受已知格式，写后必须回读验证。
- (BOOL)write:(Packet)key value:(int)value {
    Packet request = {.key=key.key, .size=key.size, .command=6}, response = {0};
    if (key.type == 'ui8 ' && key.size == 1 && (value == 0 || value == 1)) {
        request.data[0] = value;
    } else if (key.type == 'flt ' && key.size == 4 && value > 1) {
        float target = value;
        memcpy(request.data, &target, sizeof(target));
    } else if (key.type == 'fpe2' && key.size == 2 && value > 1 && value < 16384) {
        OSWriteBigInt16(request.data, 0, value * 4);
    } else return NO;
    size_t size = sizeof(Packet);
    kern_return_t result = IOConnectCallStructMethod(_port, 2, &request, sizeof(request), &response, &size);
    if (result != KERN_SUCCESS || response.result) {
        NSLog(@"温控写入未确认。SMC 键 %08x，系统返回 %08x，固件返回 %02x", key.key, result, response.result);
        return NO;
    }
    // 固件写入确认与回读可能不同步。只短暂重读，不重复下发同一写入。
    for (int attempt = 0; attempt < 5; attempt++) {
        if (number([self read:key.key]) == value) return YES;
        if (attempt < 4) [NSThread sleepForTimeInterval:0.025];
    }
    NSLog(@"温控写入后回读不匹配。SMC 键 %08x", key.key);
    return NO;
}

/// 只用模式和目标转速键，不启用测试模式。任何一步失败都让上层释放本次接管的全部风扇。
- (BOOL)drive:(NSUInteger)index rpm:(int)rpm {
    if (index >= 2) return NO;
    uint32_t offset = (uint32_t)index << 16;
    Packet mode = [self read:'F0Md'+offset];
    if (!mode.size) mode = [self read:'F0md'+offset];
    Packet target = [self read:'F0Tg'+offset];
    float min = number([self read:'F0Mn'+offset]), max = number([self read:'F0Mx'+offset]);
    if (!(min >= 0 && max > min && rpm > 1 && rpm >= min && rpm <= max) ||
        !isfinite(number(target)) || (target.type != 'flt ' && target.type != 'fpe2') ||
        mode.type != 'ui8 ' || mode.size != 1) return NO;
    if (!_owned[index]) {
        if (number(mode) != 0) return NO;
        // 即使写入后回读失败，也必须尝试恢复该风扇。
        _owned[index] = mode.key;
        if (![self saveOwnership]) { _owned[index] = 0; return NO; }
        if (![self write:mode value:1]) return NO;
    } else if (mode.key != _owned[index] || number(mode) != 1) return NO;
    return number(target) == rpm || [self write:target value:rpm];
}

/// 部分写入失败时保留尚未释放的键，供下一轮重试，不接触未接管的风扇。
- (BOOL)restore {
    for (int i = 0; i < 2; i++) {
        if (!_owned[i]) continue;
        Packet mode = [self read:_owned[i]];
        if (number(mode) == 0 || (number(mode) == 1 && [self write:mode value:0])) _owned[i] = 0;
    }
    BOOL saved = [self saveOwnership];
    return saved && !_owned[0] && !_owned[1];
}
#endif
@end
