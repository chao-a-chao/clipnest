# 截图翻译实现指南（要不要接 AI、具体怎么落）

> 配套方案：`docs/screenshot-translate-design.md`。本文回答「需要接什么服务」并给出可直接照写的代码骨架。

## 1. 结论：OCR 不用接 AI，翻译要接一个 API

| 环节 | 需要外部服务？ | 用什么 | 费用 | 网络 |
| --- | --- | --- | --- | --- |
| 文字识别 OCR | **不需要** | macOS 系统 Vision 框架；Windows 系统 `Windows.Media.Ocr` | 0 | 离线 |
| 文字翻译 | **需要** | 大模型 API（OpenAI 兼容）或传统翻译 API（DeepL / 百度 / 微软…） | 用户自备密钥，按量计费 | 仅发送文字 |
| 截图抓取 | 不需要 | 现有 `platform::capture_screen()`（macOS `screencapture` / Windows GDI） | 0 | 离线 |
| 后端服务器 | **不需要** | App 内 Rust 直接 HTTPS 调用户配置的接口 | 0 | — |

所以不存在「要不要自己搭一个 AI 服务」的问题：

- **OCR 不要接 AI**。系统自带 OCR 中文识别已经够用，免费、离线、快，而且截图不用离开本机。接多模态大模型做 OCR 要把整张截图上传，贵、慢、还破坏隐私承诺，不采用。
- **翻译必须接第三方**。本机没有靠谱的中英翻译模型，塞一个本地模型会让安装包涨几百 MB，质量还不如云端。翻译时只把 OCR 出来的**文字**发给用户自己配置的服务，图片永远不出本机。
- **不内置任何密钥**。用户自己在设置里填，密钥存系统钥匙串（macOS Keychain / Windows Credential Manager）。

## 2. 翻译服务选哪家

两类，都是「注册 → 拿 API Key → 填进设置」：

| 类型 | 代表 | 优点 | 注意 | 适合 |
| --- | --- | --- | --- | --- |
| 大模型 API（OpenAI 兼容） | DeepSeek、通义千问、Kimi、硅基流动、OpenAI、自建 one-api / new-api / LiteLLM | 翻译质量最好，能处理术语、语境、中英混排；一个适配器覆盖所有兼容网关 | 要填「模型名」；按 token 计费（截图翻译每次几十到几百字，成本极低） | **推荐默认** |
| 传统翻译 API | DeepL、百度翻译、微软 Translator、有道 | 快、稳定、按字符计费；DeepL / 微软有免费额度，百度有免费额度（以官网为准） | 逐段直译，长句和术语不如大模型；各家语言码、签名方式不同 | 国内直连选百度；追求译文质量选 DeepL |

**落地顺序建议**：

1. **先做「OpenAI 兼容」**：一个适配器就能接 DeepSeek / 通义 / Kimi / 硅基流动 / OpenAI / 各种自建网关，用户想换服务只改地址 + 模型 + 密钥。
2. **再做 DeepL 和百度**：覆盖不想用大模型、或想用免费额度的用户。三家就够首版，其余按需加。

设置页里就是：`服务类型`（OpenAI 兼容 / DeepL / 百度）+ `接口地址`（带默认值可改）+ `模型名`（仅 OpenAI 兼容）+ `API 密钥`（百度另需 `AppID`）+ `测试连接`。

## 3. 具体代码落点

### 3.1 依赖与构建

`src-tauri/Cargo.toml`：

```toml
[build-dependencies]
# 现有 build.rs 直接用 xcrun clang 编译 .m，不需要 cc crate

[dependencies]
keyring = { version = "3", features = ["apple-native", "windows-native"] }

[target.'cfg(target_os = "windows")'.dependencies]
windows = { version = "0.61", features = [
  "Media_Ocr", "Graphics_Imaging", "Globalization", "Storage_Streams", "Foundation"
] }
```

`src-tauri/build.rs` 在现有 `thermal_client()` 旁边加一个 `ocr_client()`：把 `../macos/Sources/Ocr.m` 按同样方式用 `xcrun clang -arch <arch> -mmacosx-version-min=13.0 -fobjc-arc -Os -c` 编成 `.o`，`cargo:rustc-link-arg` 链接，再加框架 `Vision`、`CoreGraphics`、`ImageIO`、`Foundation`。

### 3.2 macOS OCR：`macos/Sources/Ocr.m`

```objc
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
#import <ImageIO/ImageIO.h>
#include <stdlib.h>
#include <string.h>

// 输入 PNG 字节，返回 JSON 数组字符串（调用方 free）：[{text,conf,x,y,w,h}]，坐标左上原点归一化。
char *cn_ocr_png(const uint8_t *bytes, size_t len) {
  @autoreleasepool {
    NSData *data = [NSData dataWithBytes:bytes length:len];
    CGImageSourceRef src = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
    if (!src) return strdup("[]");
    CGImageRef img = CGImageSourceCreateImageAtIndex(src, 0, NULL);
    CFRelease(src);
    if (!img) return strdup("[]");

    VNRecognizeTextRequest *req = [[VNRecognizeTextRequest alloc] init];
    req.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
    req.usesLanguageCorrection = YES;
    if (@available(macOS 13.0, *)) req.automaticallyDetectsLanguage = YES;
    req.recognitionLanguages = @[@"zh-Hans", @"zh-Hant", @"en-US", @"ja-JP", @"ko-KR"];

    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:img options:@{}];
    NSError *err = nil;
    [handler performRequests:@[req] error:&err];
    CGImageRelease(img);
    if (err) return strdup("[]");

    NSMutableArray *out = [NSMutableArray array];
    for (VNRecognizedTextObservation *obs in req.results) {
      VNRecognizedText *top = [[obs topCandidates:1] firstObject];
      if (!top) continue;
      CGRect b = obs.boundingBox; // Vision 原点在左下，转成左上
      [out addObject:@{
        @"text": top.string ?: @"",
        @"conf": @(top.confidence),
        @"x": @(b.origin.x),
        @"y": @(1.0 - b.origin.y - b.size.height),
        @"w": @(b.size.width),
        @"h": @(b.size.height)
      }];
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:out options:0 error:nil];
    NSString *text = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    return strdup(text.UTF8String ?: "[]");
  }
}
```

`src-tauri/src/ocr.rs` 的 macOS 部分：

```rust
#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::CStr;
    extern "C" { fn cn_ocr_png(bytes: *const u8, len: usize) -> *mut std::os::raw::c_char; }
    pub fn recognize(png: &[u8]) -> Result<Vec<Line>, String> {
        let ptr = unsafe { cn_ocr_png(png.as_ptr(), png.len()) };
        if ptr.is_null() { return Err("识别失败".into()); }
        let json = unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() };
        unsafe { libc::free(ptr as *mut std::ffi::c_void) };
        serde_json::from_str(&json).map_err(|_| "识别结果无效".to_string())
    }
}
```

### 3.3 Windows OCR：`src-tauri/src/ocr.rs` 的 `cfg(windows)` 部分

流程：PNG 字节 → `InMemoryRandomAccessStream`（`DataWriter` 写入）→ `BitmapDecoder::CreateAsync` → `GetSoftwareBitmapAsync` → 非 Bgra8 则 `SoftwareBitmap::Convert` → `OcrEngine::TryCreateFromLanguage(&Language::CreateLanguage("zh-Hans"))`（失败回退 `TryCreateFromUserProfileLanguages`）→ `RecognizeAsync(&bitmap)?.get()` → 遍历 `Lines` 与 `Words` 的 `BoundingRect` 拼出每行文本与行框。

要点：

- 在 `spawn_blocking` 线程先 `windows::core::initialize_mta()`（或 `RoInitialize(RO_INIT_MULTITHREADED)`），WinRT 异步 `.get()` 会阻塞等待。
- 语言包检测：`OcrEngine::AvailableRecognizerLanguages()`；中文语言包缺失时返回 `UnsupportedLang`，前端提示去 Windows 设置安装。
- 需要 `windows` crate（不是现有 `windows-sys`，`windows-sys` 只有 Win32）。

### 3.4 行 → 段落合并（两平台共用）

```rust
/// 行按 y 升序；间隙 ≤ 0.7 倍行高、水平重叠 ≥ 0.3、上一行不以句末标点结尾 → 同段。
pub fn merge_lines(mut lines: Vec<Line>) -> Vec<Block> {
    lines.sort_by(|a, b| a.y.total_cmp(&b.y));
    let mut blocks: Vec<Block> = Vec::new();
    for line in lines {
        let join = blocks.last().is_some_and(|prev| {
            let gap = line.y - (prev.y + prev.h);
            let overlap = (prev.x + prev.w).min(line.x + line.w) - prev.x.max(line.x);
            gap <= 0.7 * prev.h
                && overlap >= 0.3 * prev.w.min(line.w)
                && !prev.text.trim_end().ends_with(['。', '！', '？', '.', '!', '?', '：', ':'])
        });
        if join {
            let prev = blocks.last_mut().unwrap();
            prev.text.push_str(&line.text);
            prev.h = line.y + line.h - prev.y;
        } else {
            blocks.push(Block { id: blocks.len(), text: line.text, x: line.x, y: line.y, w: line.w, h: line.h });
        }
    }
    blocks
}
```

语言检测（本地字符块统计，不联网）：含假名 → `ja`；含谚文 → `ko`；汉字占比 > 30% 且无假名 → `zh-Hans`；西里尔 → `ru`；其余 → `en`。

### 3.5 翻译：`src-tauri/src/translate.rs`

```rust
pub struct TranslateInput { pub segments: Vec<String>, pub source: String, pub target: String }
pub struct TranslateOutput { pub segments: Vec<String>, pub detected_source: Option<String> }

pub enum TranslateError {
    NotConfigured, Auth, RateLimited, Quota, Timeout, Network,
    BadResponse, TextTooLong, UnsupportedLang, Server, InvalidConfig(String),
}
```

统一 HTTP 封装（`ureq` 3，沿用 `panel.rs::fetch_version` 的写法；注意 Windows 需要 `native-tls` agent）：

```rust
fn post_json(url: &str, headers: &[(&str, &str)], body: &str, timeout: Duration)
    -> Result<(u16, String), TranslateError>
{
    #[cfg(windows)]
    let agent = ureq::Agent::config_builder()
        .tls_config(ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::NativeTls)
            .root_certs(ureq::tls::RootCerts::PlatformVerifier)
            .build())
        .build()
        .new_agent();
    #[cfg(not(windows))]
    let agent = ureq::Agent::new_with_defaults();

    let mut req = agent.post(url).header("Content-Type", "application/json");
    for (k, v) in headers { req = req.header(*k, *v); }
    let response = req.config().timeout_global(Some(timeout)).build().send(body);
    match response {
        Ok(mut r) => Ok((r.status().as_u16(), r.body_mut().read_to_string().unwrap_or_default())),
        Err(ureq::Error::StatusCode(code)) => Err(map_status(code)),
        Err(ureq::Error::Timeout(_)) => Err(TranslateError::Timeout),
        Err(_) => Err(TranslateError::Network),
    }
}
```

> ureq 3 默认把非 2xx 当 `Error::StatusCode(code)` 返回，要先取状态码再细分 401/403、429、5xx。

**OpenAI 兼容**（首选）：

```
POST {endpoint}/chat/completions
Authorization: Bearer <key>
Content-Type: application/json

{"model":"deepseek-chat","temperature":0,
 "messages":[
   {"role":"system","content":"You are a translator. The user sends a JSON array of strings. Translate each item to {target}. Output ONLY a JSON array of translated strings with the same length and order. Keep numbers, placeholders, URLs and code unchanged."},
   {"role":"user","content":"[\"Hello\",\"World\"]"}
 ]}
```

解析：取 `choices[0].message.content`，去掉可能的 ```json 围栏后 `serde_json::from_str::<Vec<String>>`；失败则把 `\n\n` 拼接结果当单段降级。

**DeepL**：

```
POST https://api-free.deepl.com/v2/translate      （Pro 用 https://api.deepl.com/v2/translate）
Authorization: DeepL-Auth-Key <key>
{"text":["Hello","World"],"target_lang":"ZH","source_lang":"EN"}
```

响应 `translations[].text`，顺序对应。密钥以 `:fx` 结尾的是 Free 版。目标语言用大写码：`ZH / EN / JA / KO / FR / DE / ES / RU`（`ZH-HANS` / `ZH-HANT` 可按需）。

**百度翻译**：

```
POST https://fanyi-api.baidu.com/api/trans/vip/translate
Content-Type: application/x-www-form-urlencoded
q=Hello&from=en&to=zh&appid=<APPID>&salt=<随机>&sign=md5(appid + q + salt + key)
```

`md-5` 已在依赖里。`q` 用 `\n\n` 拼段落，回包 `trans_result[].dst` 按 `\n\n` 拆回；`error_code` 映射：`54001` → Auth，`54003` → RateLimited，`54004` → Quota，`58001` → UnsupportedLang。`q` 上限 6000 字节，中文按 3 字节算，超过就分批。

语言码映射表（内部码 → 各家）：内部统一 `auto | zh-Hans | zh-Hant | en | ja | ko | fr | de | es | ru`；百度 `zh/en/jp/kor/fra/de/spa/ru`，DeepL `ZH/EN/JA/KO/FR/DE/ES/RU`。

### 3.6 配置与密钥：`translate.rs` + `secret.rs`

配置写 `dirs::data_dir()/app.clipnest.mac/translate.json`（与 `notes.json`、`shortcut*.json` 同目录），沿用 `shortcut.rs::persist_to` 的 `NamedTempFile + persist` 原子写：

```json
{"version":1,"autoTranslate":true,"provider":"openai",
 "endpoint":"https://api.deepseek.com/v1","model":"deepseek-chat",
 "appId":"","region":"","source":"auto","target":"auto",
 "timeoutSec":15,"defaultMode":"compare"}
```

密钥（`secret.rs`）：

```rust
fn entry(provider: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("app.clipnest.translate", provider).map_err(|_| "无法访问系统钥匙串".to_string())
}
pub fn set(provider: &str, secret: &str) -> Result<(), String> {
    entry(provider)?.set_password(secret).map_err(|_| "密钥保存失败".to_string())
}
pub fn get(provider: &str) -> Option<String> {
    entry(provider).ok()?.get_password().ok()
}
```

- `translate.json` 里永远不出现密钥；读配置给前端只返回 `{ hasKey, keyHint: "••••3f9a" }`。
- 先写钥匙串成功再写配置；钥匙串失败整次保存失败，不降级明文。
- 实测一下临时签名构建：macOS 换版本后钥匙串条目是否仍可读（按 service 定位，通常没问题）。

### 3.7 Tauri 命令（`shot.rs` + `panel.rs`）

```rust
#[tauri::command]
pub async fn shot_ocr(data_url: String, session: u64) -> Result<OcrResult, String> {
    let png = crate::shot::decode_png(&data_url)?;      // 复用现有校验
    tauri::async_runtime::spawn_blocking(move || crate::ocr::recognize_png(&png, session))
        .await.map_err(|_| "识别失败".to_string())?
}

#[tauri::command]
pub async fn shot_translate(segments: Vec<String>, source: String, target: String)
    -> Result<TranslateOutput, String> { /* 读配置 + 钥匙串 → provider → spawn_blocking */ }
```

- `panel.rs` 的 `generate_handler!` 注册 `shot_ocr`、`shot_translate`、`translate_config_get/set`、`translate_secret_set/clear`、`translate_test`、`set_translate_shortcut`。
- `screenshot_capture(translate: Option<bool>)`、`panel::start_capture(app, translate: bool)`：`Shots` 里加 `AtomicBool`，`shot_translate_mode()` 命令给 `capture.js` 读（翻译模式 = 快捷键进入，强制自动翻译）。
- 命令名在 JS 侧用驼峰：`native.call('shotOcr', { dataUrl, session })`、`native.call('translateConfigGet')` 等（与现有 `copyPrivate` / `screenshotCapture` 一致）。

### 3.8 前端：`capture.js` 挂到现有选区流程

```js
let trSeq = 0, trTimer = 0, trState = 'off', trAuto = false, trMode = false;

/** 选区原图（不含标注）裁剪为 PNG，OCR 用这个，标注不干扰识别。 */
function exportRawPng() {
  const box = cropView(rect, view, naturalW, naturalH);
  const out = document.createElement('canvas');
  out.width = box.sw; out.height = box.sh;
  out.getContext('2d').drawImage(baseCanvas, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  return out.toDataURL('image/png');
}

function cancelTranslate() { ++trSeq; clearTimeout(trTimer); hideTrCard(); trState = 'off'; }
function scheduleTranslate(delay = 250) {
  clearTimeout(trTimer);
  if (!rect || phase !== 'ready' || (!trAuto && !trMode)) return;
  trTimer = setTimeout(runTranslate, delay);
}

async function runTranslate() {
  if (!rect || phase !== 'ready' || busy) return;
  const session = ++trSeq;
  setTrState('ocr');
  try {
    const { blocks, lang } = await native.call('shotOcr', { dataUrl: exportRawPng(), session });
    if (session !== trSeq) return;
    if (!blocks.length) return setTrState('empty');
    renderOriginal(blocks);
    setTrState('translating');
    const out = await native.call('shotTranslate', {
      session, segments: blocks.map(b => b.text), source: lang, target: currentTarget(lang)
    });
    if (session !== trSeq) return;
    renderTranslations(out.segments);
    setTrState('done');
  } catch (error) {
    if (session === trSeq) setTrState('error', error.message);
  }
}
```

接入点（都只加一行）：

- `enterReady()` 末尾：`scheduleTranslate(250);`
- 选区调整结束（`finishDrag` 里 `resize` / `move` 分支）：`scheduleTranslate(400);`
- `resetSelection()`、`cancelAll()`、`copyAndFinish()`、`pinNow()`、`savePng()`：`cancelTranslate();`
- 现有 `target?.closest('#bar')` 的判断统一改成 `target?.closest('#bar, #trCard')`（pointerdown / move / up / dblclick / keydown）。
- 键盘：`Escape` 时若卡片可见 → 只关卡片并 `cancelTranslate()`，不调用 `shotCancel`；否则保持现有逻辑。
- `exportPng()` 不改：它只合成 `baseCanvas + annot`，卡片 DOM 不会进图。
- 复制译文：`native.call('copyPrivate', { text })`（现有命令，不进剪贴板历史）。

### 3.9 设置页：`desktop/index.html` + `desktop.mjs`

在「截图」卡片后加一张 `settings-card`：`框选后自动翻译` 开关（`switch`）、`截图翻译快捷键` 录入按钮、`服务类型` select、`接口地址` input、`模型` input（仅 OpenAI 兼容显示）、`AppID`（仅百度显示）、`API 密钥` password + 清除、`源语言` / `目标语言` select、`超时` input、`测试连接` + `保存` 按钮 + 状态行。

- 打开设置页时 `translateConfigGet` 回填；`保存` 分别调 `translateConfigSet` 和 `translateSecretSet`（密钥非空才调）。
- 快捷键录入复用现有 `recording = 'shot'` 机制，加 `recording = 'translate'`，调 `setTranslateShortcut`。
- 卡片「去设置」：`native.call('shotCancel')` 后 `native.call('openMain', { view: 'settings' })`，并 `emit` 一个事件让设置页滚到「截图翻译」分组。

## 4. 先用 curl 验证密钥，再写代码

```bash
# OpenAI 兼容（DeepSeek 为例）
curl https://api.deepseek.com/chat/completions \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","temperature":0,"messages":[{"role":"user","content":"Translate to Chinese, output only the translation: Hello world"}]}'

# DeepL Free
curl -X POST https://api-free.deepl.com/v2/translate \
  -H "Authorization: DeepL-Auth-Key $KEY" \
  -d "text=Hello world&target_lang=ZH"
```

百度：`sign = md5(appid + q + salt + key)`，用 `curl "https://fanyi-api.baidu.com/api/trans/vip/translate?q=Hello&from=en&to=zh&appid=$APPID&salt=1&sign=$SIGN"` 验证。

「测试连接」按钮在 App 里做同样的事：用当前表单值翻译 `Hello`，返回耗时与样例译文。

## 5. 开发顺序（P0）

1. `translate.json` 读写 + `secret.rs` 钥匙串 + 设置页表单（先能存能读）。
2. `translate.rs` 的 OpenAI 兼容 + `translateTest` + 设置页「测试连接」（先用 curl 验证过的 key 跑通）。
3. macOS `Ocr.m` + `ocr.rs`（Vision）；Windows WinRT OCR（可后置到 Windows 机器上验）。
4. `shot_ocr` / `shot_translate` 命令 + `panel.rs` 注册。
5. `capture.html/js/css`：`#trCard`、状态机、防抖、`cardPlacement`（`shot-geom.mjs`）。
6. 截图翻译快捷键（`shortcut-translate.json`）+ 托盘菜单 + `screenshot_capture(translate)`。
7. DeepL、百度适配器；`shot.test.mjs` 加 `cardPlacement`；`shot-ui.mjs` 加翻译桩；`translate.test.mjs`。

## 6. 容易踩的坑

- **ureq 3 非 2xx**：默认返回 `Err(Error::StatusCode)`，别当成网络错误；先拿状态码再映射 401/429/5xx。
- **Windows TLS**：`ureq` 在 Windows 上必须用 `native-tls` + `PlatformVerifier`（照抄 `fetch_version`），否则 https 直接失败。
- **WinRT 线程**：`OcrEngine` 异步调用 `.get()` 前要初始化 MTA，且放在 `spawn_blocking`，不要在 WebView 主线程跑。
- **Retina / DPI**：`dataUrl` 是物理像素，Vision / WinRT 的框是归一化坐标，不需要再乘 `devicePixelRatio`；`cardPlacement` 用 CSS 像素，两者别混。
- **自动翻译防抖**：`enterReady` 和选区调整后都会触发，必须 `session` 自增丢弃旧结果，否则快速拖动会串结果。
- **卡片别进导出**：`exportPng()` 只用 `baseCanvas + annot`，不要在卡片里再画到 canvas 上。
- **标注不触发重识别**：OCR 用 `exportRawPng()`（不含 `annot`），否则画了马赛克反而识别不到原文。
- **Windows 中文 OCR 语言包**：系统没装中文语言包时 `TryCreateFromLanguage("zh-Hans")` 会失败，要回退并提示。
- **钥匙串**：临时签名构建重装后如果读不到密钥，提示重新填写，绝不降级写明文到 `translate.json`。
