// 不链接 IOKit。测试翻译单元中替换全部硬件入口，只能访问内存中的虚构固件。
#import <IOKit/IOKitLib.h>
#import <assert.h>
#define IOServiceGetMatchingService(...) 1
#define IOObjectRelease(...) ((void)0)
#define IOServiceOpen(service,task,kind,port) (*(port)=1,KERN_SUCCESS)
#define IOServiceClose(...) ((void)0)
static BOOL virtualSMC(const void *input, void *output);
#define IOConnectCallStructMethod(port,selector,input,size,output,length) ((void)(length), virtualSMC(input,output)?KERN_SUCCESS:KERN_FAILURE)
#import "Thermal.m"

static int modes[2], targets[2], writes, staleModeReads;
static BOOL failTarget, failRestore, lostAcknowledgement;

/// 模拟两套不同格式的 SMC 寄存器，额外键、越权写入或错误编码一律中止测试。
static BOOL virtualSMC(const void *input, void *output) {
    Packet p = *(const Packet *)input, *reply = output;
    int index = ((p.key >> 16) & 255) - '0';
    assert(index == 0 || index == 1);
    uint32_t key = p.key - (index << 16);
    BOOL mode = key == (index ? 'F0md' : 'F0Md');
    if (!mode && key != 'F0Tg' && key != 'F0Mn' && key != 'F0Mx') return NO;
    if (p.command == 9) {
        reply->type = mode ? 'ui8 ' : index ? 'fpe2' : 'flt ';
        reply->size = mode ? 1 : index ? 2 : 4;
        return YES;
    }
    if (p.command == 5) {
        float value = key == 'F0Mn' ? 1100 : key == 'F0Mx' ? 5000 : targets[index];
        if (mode) {
            reply->data[0] = modes[index];
            if (modes[index] == 1 && staleModeReads > 0) {
                staleModeReads--;
                reply->data[0] = 0;
            }
        }
        else if (index) OSWriteBigInt16(reply->data,0,(int)value * 4);
        else memcpy(reply->data,&value,4);
        return YES;
    }
    assert(p.command == 6 && (mode || key == 'F0Tg'));
    writes++;
    if (mode) {
        if (failRestore && !p.data[0]) return NO;
        modes[index] = p.data[0];
        return !lostAcknowledgement;
    }
    if (failTarget) return NO;
    if (index) targets[index] = OSReadBigInt16(p.data,0)/4;
    else {
        float value;
        memcpy(&value,p.data,4);
        targets[index] = value;
    }
    return YES;
}

/// 检查类型转换、拒绝外部控制、越界拒写、部分失败、恢复重试及未确认的模式写入。
int main(void) {
    @autoreleasepool {
        CNHardware *device = [CNHardware new];
        modes[0] = 1;
        assert(![device drive:0 rpm:2200] && [device restore] && modes[0] == 1);
        modes[0] = 0;
        assert(![device drive:2 rpm:2200] && ![device drive:1 rpm:1099] && ![device drive:0 rpm:5100] && !writes);
        // 固件确认写入后，允许短时回读旧值，禁止重复写模式。
        staleModeReads = 2;
        assert([device drive:0 rpm:3210] && [device drive:1 rpm:2345]);
        assert(targets[0] == 3210 && targets[1] == 2345 && modes[0] && modes[1] && writes == 4);
        assert([device drive:0 rpm:3210] && writes == 4);
        failTarget = failRestore = YES;
        assert(![device drive:1 rpm:2222] && ![device restore]);
        failRestore = NO;
        assert([device restore] && !modes[0] && !modes[1]);
        lostAcknowledgement = YES;
        assert(![device drive:1 rpm:2222] && modes[1]);
        lostAcknowledgement = NO;
        assert([device restore] && !modes[1]);
        NSString *temporary = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
        assert([NSFileManager.defaultManager createDirectoryAtPath:temporary withIntermediateDirectories:NO attributes:nil error:nil]);
        NSString *journal = [temporary stringByAppendingPathComponent:@"ownership.json"];
        assert([device useJournal:journal]);
        failTarget = NO;
        assert([device drive:0 rpm:2500] && modes[0] && [NSFileManager.defaultManager fileExistsAtPath:journal]);
        // 模拟进程被杀，新对象仅依据持久化记录恢复本次控制，外部手动模式保持。
        modes[1] = 1;
        device = [CNHardware new];
        assert([device useJournal:journal] && [device restore] && !modes[0] && modes[1]);
        assert(![NSFileManager.defaultManager fileExistsAtPath:journal]);
        assert([NSFileManager.defaultManager removeItemAtPath:temporary error:nil]);
        puts("通过：虚构 SMC 双格式、外部占用、失败回读和异常退出恢复记录");
    }
}
