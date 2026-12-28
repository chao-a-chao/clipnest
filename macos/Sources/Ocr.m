#import "Ocr.h"
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
#include <stdlib.h>
#include <string.h>

static char *cn_ocr_strdup(NSString *text) {
    const char *utf8 = text.UTF8String;
    if (!utf8) {
        return strdup("");
    }
    return strdup(utf8);
}

static int cn_ocr_fail(NSString *message, char **out_error) {
    if (out_error) {
        *out_error = cn_ocr_strdup(message ?: @"识别文字失败");
    }
    return 1;
}

int cn_ocr_image(const uint8_t *bytes, size_t len, char **out_text, char **out_error) {
    if (out_text) {
        *out_text = NULL;
    }
    if (out_error) {
        *out_error = NULL;
    }
    if (!bytes || len == 0) {
        return cn_ocr_fail(@"图片数据为空，无法识别文字", out_error);
    }

    @autoreleasepool {
        NSData *data = [NSData dataWithBytesNoCopy:(void *)bytes length:len freeWhenDone:NO];
        VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
        request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        request.usesLanguageCorrection = YES;

        // 优先启用简体中文、繁体中文与英文，仅保留当前系统实际支持的语言。
        NSError *langError = nil;
        NSArray<NSString *> *supported = [request supportedRecognitionLanguagesAndReturnError:&langError];
        if (!langError && supported.count > 0) {
            NSMutableArray<NSString *> *preferred = [NSMutableArray array];
            for (NSString *lang in @[@"zh-Hans", @"zh-Hant", @"en-US"]) {
                if ([supported containsObject:lang]) {
                    [preferred addObject:lang];
                }
            }
            if (preferred.count > 0) {
                request.recognitionLanguages = preferred;
            }
        }

        VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithData:data options:@{}];
        NSError *error = nil;
        BOOL ok = [handler performRequests:@[request] error:&error];
        if (!ok) {
            NSString *detail = error.localizedDescription.length > 0
                ? [NSString stringWithFormat:@"文字识别失败：%@", error.localizedDescription]
                : @"无法解析该图片进行文字识别";
            return cn_ocr_fail(detail, out_error);
        }

        NSMutableArray<NSString *> *lines = [NSMutableArray array];
        for (VNRecognizedTextObservation *observation in request.results) {
            VNRecognizedText *candidate = [observation topCandidates:1].firstObject;
            if (candidate.string.length > 0) {
                [lines addObject:candidate.string];
            }
        }

        NSString *joined = [lines componentsJoinedByString:@"\n"];
        if (out_text) {
            *out_text = cn_ocr_strdup(joined);
        }
        return 0;
    }
}

void cn_ocr_free(char *ptr) {
    if (ptr) {
        free(ptr);
    }
}