#ifndef CLIPNEST_OCR_H
#define CLIPNEST_OCR_H

#include <stddef.h>
#include <stdint.h>

// 使用 macOS Vision 框架离线识别图片字节中的文字。
// 成功返回 0，out_text 指向 UTF-8 字符串（未识别到文字时为空字符串）；
// 失败返回非 0，out_error 指向中文错误说明。
// 两个输出指针均需调用 cn_ocr_free 释放。
int cn_ocr_image(const uint8_t *bytes, size_t len, char **out_text, char **out_error);

// 释放由 cn_ocr_image 分配的 UTF-8 字符串。
void cn_ocr_free(char *ptr);

#endif