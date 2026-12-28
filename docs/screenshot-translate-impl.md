# 截图翻译实现指南（要不要接 AI、具体怎么落）

> 配套方案：`docs/screenshot-translate-design.md`。本文回答「需要接什么服务」并给出可直接照写的代码骨架。

## 1. 结论：OCR 不用接 AI，翻译要接一个 API

| 环节 | 需要外部服务？ | 用什么 | 费用 | 网络 |
| --- | --- | --- | --- | --- |
| 文字识别 OCR | **不需要** | macOS 系统 Vision 框架；Windows 系统 `Windows.Media.Ocr` | 0 | 离线 |
| 文字翻译 | **需要** | 默认免密钥在线通道（Google 优先，失败整体回退 MyMemory）；可选自备密钥：OpenAI 兼容大模型 / DeepL / 百度 | 默认免费；自备密钥按量计费 | 仅发送识别出的文字 |
| 截图抓取 | 不需要 | 现有 `platform::capture_screen()`（macOS `screencapture` / Windows GDI） | 0 | 离线 |
| 后端服务器 | **不需要** | App 内 Rust 直接 HTTPS 调用户配置的接口 | 0 | — |

所以不存在「要不要自己搭一个 AI 服务」的问题：

- **OCR 不要接 AI**。系统自带 OCR 中文识别已经够用，免费、离线、快，而且截图不用离开本机。接多模态大模型做 OCR 要把整张截图上传，贵、慢、还破坏隐私承诺，不采用。
- **翻译必须接第三方**。本机没有靠谱的中英翻译模型，塞一个本地模型会让安装包涨几百 MB，质量还不如云端。翻译时只把 OCR 出来的**文字**发给用户自己配置的服务，图片永远不出本机。
- **不内置任何官方密钥，默认免密钥、可选自备密钥**。装上即可用内置免费通道（Google `translate.googleapis.com` 优先，任何失败整体回退 MyMemory `api.mymemory.translated.net`），不用注册；追求稳定或质量时再在设置里填自己的密钥（OpenAI 兼容 / DeepL / 百度）。密钥存独立的 `translate-secrets.json`（macOS 下 0600 私有文件，Windows 在用户数据目录），不写进 `translate.json`、不回传前端明文。

## 2. 翻译服务选哪家

最终实现是「**免密钥默认 + 可选自备 Key**」：

- **免密钥通道（默认，`free`）**：Google 免费接口优先，失败整体回退 MyMemory；无需注册、无需 Key，适合大多数人。缺点是公共通道有频率 / 长度限制，稳定性不受我们控制。
- **自备密钥通道**：下面两类，都是「注册 → 拿 API Key → 填进设置」，适合需要更高稳定性、术语一致性或批量翻译的用户。

两类自备通道：

| 类型 | 代表 | 优点 | 注意 | 适合 |
| --- | --- | --- | --- | --- |
| 大模型 API（OpenAI 兼容） | DeepSeek、通义千问、Kimi、硅基流动、OpenAI、自建 one-api / new-api / LiteLLM | 翻译质量最好，能处理术语、语境、中英混排；一个适配器覆盖所有兼容网关 | 要填「模型名」；按 token 计费（截图翻译每次几十到几百字，成本极低） | **推荐默认** |
| 传统翻译 API | DeepL、百度翻译、微软 Translator、有道 | 快、稳定、按字符计费；DeepL / 微软有免费额度，百度有免费额度（以官网为准） | 逐段直译，长句和术语不如大模型；各家语言码、签名方式不同 | 国内直连选百度；追求译文质量选 DeepL |

**落地顺序（已按此实施）**：

1. **免密钥通道**作为默认，装好即用，不强迫用户注册。
2. **OpenAI 兼容**：一个适配器就能接 DeepSeek / 通义 / Kimi / 硅基流动 / OpenAI / 各种自建网关，用户想换服务只改地址 + 模型 + 密钥。
3. **DeepL 和百度**：覆盖不想用大模型、或想用免费额度的用户。

设置页（「截图翻译」分组）里就是：`翻译服务`（免密钥通道 / OpenAI 兼容 / DeepL / 百度）+ `接口地址`（仅自备通道显示，可改）+ `模型`（仅 OpenAI 兼容）+ `APP ID`（仅百度）+ `API 密钥`（保存 / 清除，只回显末四位）+ `保存设置` + `测试翻译`。

## 3. 具体代码落点

### 3.1 依赖与构建

`src-tauri/Cargo.toml`：

```toml
[build-dependencies]
# 现有 build.rs 直接用 xcrun clang 编译 .m，不需要 cc crate

[dependencies]
# 实际未新增任何依赖：ureq / md-5 / tempfile / serde 均已在依赖中；不引入 keyring

[target.'cfg(target_os = "windows")'.dependencies]
windows = { version = "0.61", features = [
  "Media_Ocr", "Graphics_Imaging", "Globalization", "Storage_Streams", "Foundation"
] }
```

> 实际状态：这套 OCR 构建（`ocr_client()`、`Ocr.m`、WinRT OCR）已在 v0.18.0 的 OCR 基线中完成，翻译功能直接复用 `platform_ocr::recognize`；本节与 3.2–3.4 作为原理参考保留。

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

> 实际实现（`src-tauri/src/translate.rs`）：`TranslateOutput { segments: Vec<String>, detected_source: Option<String>, provider: String }`；内部错误枚举 `TError { Config, Auth, RateLimited, Quota, Timeout, Network, BadResponse, TooLong, Unsupported, Server }`，`message()` 映射为中文提示；`translate_text(segments, source, target)` 读取 `translate.json` 与 `translate-secrets.json` 后在 `spawn_blocking` 中调用 `translate_with_config`。
>
> 四个通道：`free`（`translate.googleapis.com/translate_a/single` 逐段请求，任一失败则整批改用 `api.mymemory.translated.net/get` 作为回退）、`openai`（`{endpoint}/chat/completions`，系统提示要求输出与输入等长的 JSON 字符串数组，解析失败或段数不符回退按行拆分）、`deepl`（`api-free.deepl.com` / `api.deepl.com`，`DeepL-Auth-Key`）、`baidu`（`fanyi-api.baidu.com/api/trans/vip/translate`，`sign = md5(app_id + q + salt + key)`，`md-5` 已在依赖）。
>
> 上限：`MAX_SEGMENTS = 80`、`MAX_TOTAL_CHARS = 8000`；空段保留占位不发送；请求按通道上限分批、保序。
>
> 下方是评审阶段的通用骨架，细节以代码为准。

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

### 3.6 配置与密钥：`translate.rs`

配置写 `dirs::data_dir()/env!("CLIPNEST_IDENTIFIER")/translate.json`（macOS 为 `~/Library/Application Support/app.clipnest.mac/translate.json`，Windows 为 `app.clipnest.windows` 目录），与 `notes.json`、`shortcut*.json` 同目录；`persist_atomic` 用 `tempfile::NamedTempFile::new_in` + Unix 0600 + `persist` 原子替换：

```json
{"version":1,"autoTranslate":false,"provider":"free",
 "endpoint":"","model":"","appId":"",
 "source":"auto","target":"auto","timeoutSec":15,"defaultMode":"compare"}
```

密钥放同目录的 `translate-secrets.json`（JSON 对象，键为 `openai` / `deepl` / `baidu`）：

```rust
fn secrets_path() -> Result<PathBuf, String> { data_path("translate-secrets.json") }
fn read_secrets() -> HashMap<String, String> { /* 读文件并反序列化，失败返回空表 */ }
fn write_secrets(map: &HashMap<String, String>) -> Result<(), String> {
    let bytes = serde_json::to_vec(map).map_err(|_| "无法保存密钥")?;
    persist_atomic(&secrets_path()?, &bytes)   // Unix 0600、原子替换
}
fn secret_for(provider: &str) -> Option<String> { /* 取对应通道密钥，空串视为未配置 */ }
```

- `translate.json` 里永远不出现密钥；`translate_secret_set(provider, secret)` 只接受 `openai` / `deepl` / `baidu`（`free` 报「该翻译通道不需要密钥」），空密钥报「请填写 API 密钥」且不落盘；`translate_secret_clear(provider)` 删除对应键后重写文件。
- 读配置给前端只返回 `ConfigView { ...配置, hasKey, keyHint }`：`keyHint` 为 `••••` + 末四位（密钥长度 ≤ 4 时只显示 `••••`），不回传明文；按 provider 分别保存，切换服务不用重填。
- **未采用系统钥匙串**：离线环境没有 `keyring` crate 缓存，引入需联网；最终用独立私有文件（Unix 0600，Windows 用户数据目录）+ 原子写。代价是保护强度低于 Keychain / Credential Manager，设置页与交付说明应如实告知，后续可换回钥匙串而不影响前端。
- `sanitize_config`：未知 provider 回退 `free`，`timeoutSec` 夹在 5–60，`defaultMode` 只接受 `compare` / `translated`，非法语言码回退 `auto`。`validate_config`：`openai` 必填模型与接口地址，`baidu` 必填 APP ID；接口地址仅允许 `https://` 或 `http://localhost | 127.0.0.1 | ::1`。

### 3.7 Tauri 命令（`translate.rs` + `shot.rs` + `panel.rs`）

```rust
#[tauri::command] pub fn translate_config_get() -> ConfigView
#[tauri::command] pub fn translate_config_set(config: TranslateConfig) -> Result<ConfigView, String>           // validate_config + 写 translate.json
#[tauri::command] pub fn translate_secret_set(provider: String, secret: String) -> Result<ConfigView, String>  // 写 translate-secrets.json
#[tauri::command] pub fn translate_secret_clear(provider: String) -> Result<ConfigView, String>
#[tauri::command] pub async fn translate_test() -> Result<TranslateOutput, String>                             // 用已保存配置翻译固定样例
#[tauri::command] pub async fn translate_text(segments: Vec<String>, source: Option<String>, target: Option<String>) -> Result<TranslateOutput, String>      // 剪贴板图片卡片
#[tauri::command] pub async fn shot_ocr(data_url: String) -> Result<String, String>                            // decode_png + platform_ocr::recognize（spawn_blocking）
#[tauri::command] pub async fn shot_translate(segments: Vec<String>, source: Option<String>, target: Option<String>) -> Result<TranslateOutput, String>
```

- `shot.rs`：`screenshot_capture(app: AppHandle, translate: Option<bool>)` → `panel::start_capture(app, translate.unwrap_or(false))`；`set_translate_mode(app, translate)` 在抓屏前写入 `Shots.translate_mode`，`shot_translate_mode()` 供 `capture.js` 读取。
- 翻译模式入口：翻译快捷键（`shortcut-translate.json`）、托盘 / 菜单栏「截图翻译」、`Signal::ScreenshotTranslate`、`CLIPNEST_SCREENSHOT_TRANSLATE`、`screenshot_capture(translate: true)`。
- `panel.rs` 的 `generate_handler!` 注册上述命令，以及 `set_translate_shortcut`、`get_shortcut`（`Status` 含 `current` / `shot` / `translate` 与各自 `*_error`）。
- 命令名在 JS 侧用驼峰：`native.call('shotOcr', { dataUrl })`、`native.call('shotTranslate', { segments, source, target })`、`native.call('translateConfigGet')` 等（`release.js` 的 `ClipNestNative.call` 自动 camelCase → snake_case）。

### 3.8 前端：`capture.js` 挂到现有选区流程

```js
// trState: idle | ocr | translating | done | error | empty
// start() 中 img.decode() 后并行读取 translateConfigGet() 与 shotTranslateMode()：
//   trAuto = !editing && Boolean(config.autoTranslate || translateMode)
//   trTarget = config.target || 'auto'；trCardMode = config.defaultMode === 'translated' ? 'translated' : 'compare'

async function runTranslate() {
  if (busy || !rect || phase !== 'ready') return;
  const session = ++trSeq;
  trState = 'ocr';
  setTrState('ocr');                                   // 卡片立即出现，状态栏「正在识别文字…」
  const text = await native.call('shotOcr', { dataUrl: exportRawPng() });   // 只用 baseCanvas 裁剪，不含标注
  if (session !== trSeq) return;                      // 选区变化 / 关闭 / 重译都递增 trSeq，过期结果丢弃
  const segments = text.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return setTrState('empty');    // 「未在选区中识别到文字」，禁用复制、不请求翻译
  setTrState('translating');
  const out = await native.call('shotTranslate', { segments, source: 'auto', target: trTarget });
  if (session !== trSeq) return;
  // 渲染对照（原文段 + 译文段）或仅译文；状态栏显示翻译服务（free → 免密钥通道）
}
```

- **触发**：① 点击工具条 `#shotTranslate` 或按 `Ctrl+T`（`event.ctrlKey && !event.metaKey && key === 't'`）重新识别并翻译；② 翻译模式进入，或设置开启「框选后自动翻译」时，`enterReady()` 后自动翻译；③ 调整 / 移动选区完成后，在翻译模式或自动翻译开关下同样自动重译；关闭卡片后重新框选也会按同样规则触发。
- **卡片骨架**：`#trCard` 含顶栏模式切换 `[data-tr-mode="compare"|"translated"]` 与 `#trClose`，正文 `#trBody`（`.tr-src` / `.tr-dst` / `.tr-placeholder` / `.tr-error`），底栏 `#trCopy`（复制译文）、`#trCopySource`（复制原文）、`#trRetry`（重新翻译）、`#trStatus`。
- **定位**：`positionTrCard()` 先用 `toolbarPlacement` 求工具条位置，再调 `shot-geom.mjs` 的 `cardPlacement(rect, innerWidth, innerHeight, cardW, cardH, barRect)`：优先选区右侧（如选区 (100,120,300×200)、1200×800 窗口时卡片 left=408、top 对齐选区顶部或落在工具栏下方），空间不足依次左侧 / 下方 / 上方，避开工具条并夹紧在窗口内；切换「对照 / 仅译文」后高度变化会重新定位。
- **复制**：`navigator.clipboard.writeText`，失败回退隐藏 textarea + `execCommand('copy')`；成功 `showToast('已复制译文')` / `'已复制原文'`，失败提示「复制失败，请手动选择文字复制」；不关闭卡片，不写入剪贴板历史。
- **事件隔离**：`mousedown` / `mousemove` / `dblclick` 对 `target?.closest('#trCard')` 直接返回；`contextmenu` 在卡片内直接 `return`（不 `preventDefault`，保留系统右键菜单），卡片外沿用原重置选区逻辑并 `closeTrCard()`；`keydown` 中 `Escape` 先 `if (trOpen) { closeTrCard(); return; }`，再按一次才 `cancelAll()`；贴图快捷键（macOS Cmd+T / F3）保持不变，Windows 上 `Ctrl+T` 归翻译、贴图保留 F3。
- `exportPng()` 不改：只合成 `baseCanvas + annot`，卡片 DOM 不进入贴图 / 复制 / 保存结果。

### 3.9 设置页：`desktop/index.html` + `desktop.mjs`

「通用」与「剪贴板」之间的 `#translateSettings` 卡片：`#translateShortcut` + `#translateShortcutRecord` + `#translateShortcutHint`、`#translateAutoToggle`、`#translateTarget`、`#translateDefaultMode`、`#translateProvider`、`data-translate-provider` 行（`free` 说明；`openai` / `deepl` / `baidu` 的 `#translateEndpoint`；`openai` 的 `#translateModel`；`baidu` 的 `#translateAppId`；三个自备通道的 `#translateSecret` / `#translateSecretSave` / `#translateSecretClear` / `#translateKeyStatus`）、`#translateSave`、`#translateTest`、`#translateSaveStatus`、`#translateTestStatus`。

- `desktop.mjs` 新增 `translateConfigGet/Set`、`translateSecretSet/Clear`、`translateTest`、`setTranslateShortcut` 调用，以及 `applyTranslateView` / `applyTranslateProviderUI` / `collectTranslateConfig` / `saveTranslateConfig` / `saveTranslateSecret` / `clearTranslateSecret` / `testTranslate`。
- **自动翻译开关点按即保存**（`saveTranslateConfig({ quiet: true })`），失败恢复原状态；目标语言、默认显示方式、翻译服务与各输入框点「保存设置」才保存，成功后同步表单的已保存状态。
- **保存密钥**先保存当前表单配置再调 `translateSecretSet`；**清除密钥**仅在已保存配置的 provider 与表单一致且 `hasKey` 时可用；**测试翻译**先保存当前表单再调 `translateTest`；密钥输入框回车等同「保存密钥」。
- 校验失败信息示例：「请填写接口地址」「请填写模型名称（例如 deepseek-chat）」「接口地址需以 https:// 开头（本机地址可用 http://localhost）」「百度翻译需要填写 APP ID」「请填写 API 密钥」；密钥回显形如 `••••5678`，不含明文。
- 快捷键录入复用 `recording = 'shot'` 机制，新增 `recording = 'translate'`，调 `setTranslateShortcut`，失败显示 `translateError`；快捷键默认值与回退见设计文档第 14 节。
- 卡片翻译遇到「未配置密钥」等错误时直接显示后端文案（如「尚未配置翻译密钥，请在设置中填写，或改用免密钥通道」），没有跨窗口「去设置」定位。
- 剪贴板图片卡片（`clipboard.js` / `styles.css` / `desktop.css`）：OCR 完成后卡片内出现「翻译」（`.clip-tr [data-action="translate"]`）→ 调 `translate_text` → 译文内嵌显示（`.clip-tr`），支持复制译文（`copy-translation`）、重新翻译、展开 / 收起（`tr-more`）、关闭；接口地址只允许 https 或本机回环地址。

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

## 5. 实际实施顺序与落地结果

1. `translate.rs`：配置（`translate.json`）与密钥文件（`translate-secrets.json`）读写、免密钥通道 + OpenAI 兼容 / DeepL / 百度适配、语言码与分批、上限、错误映射、Tauri 命令与单测。
2. `shot.rs` / `panel.rs` / `shortcut.rs` / `resident.rs` / `tray.rs` / `windows_tray.rs`：命令注册、翻译模式标志、快捷键槽位与托盘项。
3. `desktop/capture.html` / `capture.js` / `shot.css` / `shot-geom.mjs`：`#bar` 翻译按钮、`#trCard`、状态机、事件隔离、`Ctrl+T`、`cardPlacement`。
4. 设置页「截图翻译」分组与「保存与测试」交互。
5. `clipboard.js` / `styles.css` / `desktop/desktop.css`：剪贴板图片卡片内嵌 OCR 结果上的「翻译」、复制译文、重新翻译、展开 / 收起、关闭。
6. 测试：`scripts/desktop.test.mjs`（含后端接线检查）、`scripts/desktop-ui.mjs`、`scripts/shot-ui.mjs`（`translate` / `translateauto` / `translatemode` 场景）、`translate.rs` 单测与联网冒烟。
7. 打包：`node scripts/build.mjs` 后 `CLIPNEST_OUT=... bash macos/scripts/build-macos.sh`。

未做（原 P1 / P2）：贴图右键「翻译」、微软 / 有道 / 腾讯 / 阿里 Provider、翻译缓存、设置页源语言与超时输入、卡片拖动、跨窗口「去设置」定位。

## 6. 容易踩的坑

- **ureq 3 非 2xx**：默认返回 `Err(Error::StatusCode)`，别当成网络错误；先拿状态码再映射 401/429/5xx。
- **Windows TLS**：`ureq` 在 Windows 上必须用 `native-tls` + `PlatformVerifier`（照抄 `fetch_version`），否则 https 直接失败。
- **WinRT 线程**：`OcrEngine` 异步调用 `.get()` 前要初始化 MTA，且放在 `spawn_blocking`，不要在 WebView 主线程跑。
- **Retina / DPI**：`dataUrl` 是物理像素，Vision / WinRT 的框是归一化坐标，不需要再乘 `devicePixelRatio`；`cardPlacement` 用 CSS 像素，两者别混。
- **自动翻译防抖**：`enterReady` 和选区调整后都会触发，必须 `session` 自增丢弃旧结果，否则快速拖动会串结果。
- **卡片别进导出**：`exportPng()` 只用 `baseCanvas + annot`，不要在卡片里再画到 canvas 上。
- **标注不触发重识别**：OCR 用 `exportRawPng()`（不含 `annot`），否则画了马赛克反而识别不到原文。
- **Windows 中文 OCR 语言包**：系统没装中文语言包时 `TryCreateFromLanguage("zh-Hans")` 会失败，要回退并提示。
- **密钥保护**：离线环境缺少 `keyring` 缓存，最终用 0600 私有文件 `translate-secrets.json` 而非系统钥匙串；不要把它并进 `translate.json`，不要通过日志或前端状态输出明文，`ConfigView` 只给 `hasKey` / `keyHint`。

## 7. 已完成的验证（macOS arm64 实测）

- `node --test scripts/clipboard.test.mjs scripts/desktop.test.mjs scripts/shot.test.mjs scripts/release.test.mjs scripts/soak-report.test.mjs`：53 项全部通过。
- `node scripts/desktop-ui.mjs`：6/6（macOS / Windows × 工具箱 / 快捷键剪贴板 / 菜单栏面板），含剪贴板图片卡片翻译与设置页翻译分组交互。
- `node scripts/shot-ui.mjs`：19/19，含新增 `translate`、`translateauto`、`translatemode`。
- `node scripts/check.mjs`：全部通过。
- `cargo test --manifest-path src-tauri/Cargo.toml`：77 passed / 0 failed / 1 ignored。
- 联网冒烟：`cargo test --manifest-path src-tauri/Cargo.toml live_free_channel -- --ignored --nocapture` 通过（英译中两段、中译英、auto 两个方向，约 2.1s）。
- **未在 Windows 实机验证**：WinRT OCR、Windows 翻译通道 TLS 与快捷键仅通过界面模拟 / 单测覆盖；`/Applications/ClipNest.app` 需退出旧进程后手动安装新包。
