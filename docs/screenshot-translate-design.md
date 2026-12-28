# 截图翻译（OCR + 翻译）方案设计

> 状态：**已实施**（v0.18.0 基线上完成，分支 `ocr-on-main`）。本文保留原始评审稿，文末「14. 实施结果」记录与评审稿不一致的最终取舍。
> 适用平台：macOS 13+ / Windows x64。网页演示不启用。
>
> 与评审稿相比的主要落地差异（以代码为准）：
> - **默认免密钥通道**：翻译服务默认 `free`（Google 优先，失败整体回退 MyMemory），装上即用；OpenAI 兼容 / DeepL / 百度为可选自备密钥通道。
> - **密钥存储**：因离线环境缺少 `keyring` crate 缓存，密钥改存独立私有文件 `translate-secrets.json`（0600、`NamedTempFile + persist` 原子写），不写系统钥匙串；`translate.json` 与前端状态仍不出现明文。
> - **OCR 返回纯文本**：`shot_ocr` 走现有 `platform_ocr::recognize`（macOS `macos_ocr.rs` / Windows `windows_ocr.rs`），返回按行合并后的文本；`shot_translate` 接收 `segments: string[]`，返回 `{ segments, detectedSource, provider }`。
> - **复制译文 / 原文**走截图窗口的 `navigator.clipboard.writeText`（失败回退 `execCommand('copy')`），不调用 `copyPrivate`，也不进剪贴板历史。

## 1. 现状：已有截图工具，翻译直接挂在它上面

v0.15.0 的截图链路已经完整，本次**不新增抓屏、不新增浮层窗口**：

| 环节 | 现有实现 |
| --- | --- |
| 入口 | 全局快捷键 `⇧⌘A` / `Ctrl+Alt+A`（`shortcut-shot.json`，可在设置页录入）；侧栏「截图」；菜单栏 / 托盘「截图」；设置页「开始截图」 |
| 抓屏 | `panel::start_capture` 隐藏主界面，180ms 后调用 `platform::capture_screen()`（macOS `/usr/sbin/screencapture`，Windows GDI `BitBlt`），覆盖主显示器 |
| 选区窗口 | `shot::open_capture` 把 PNG 写入 `%TEMP%/clipnest-shot/source.png`（0600），创建全屏无边框 `capture` 窗口加载 `capture.html` |
| 选区与标注 | `capture.js`：`<img id="shot">` + `baseCanvas` 显示静态图；拖拽选区 → `enterReady()` → 显示 `#bar` 标注工具条（矩形/椭圆/线条/箭头/铅笔/马克笔/文字/马赛克/模糊/橡皮擦 + 撤销重做 + 贴图/保存/复制/完成/取消），`placeBar()` 用 `toolbarPlacement` 定位 |
| 输出 | `exportPng()` 把 `baseCanvas` + 标注层 `annot` 裁剪合成 PNG → `shotCopy` / `shotSave` / `shotPin`；`pin.html/js` 支持贴图二次编辑（复用 capture 窗口） |

所以本方案只做三件事：**在现有工具条加「翻译」入口；选区完成后对选区原图做 OCR + 翻译；在 capture 窗口里贴一张结果卡片**。

## 2. 目标交互（对齐企业微信截图翻译）

1. 按**截图翻译快捷键**（新增，可自定义）→ 进入现有框选浮层；框选松手后**自动**开始识别与翻译，无需再点按钮。
2. 普通截图（`⇧⌘A`）框选松手后：若设置里「框选后自动翻译」开启（默认开），同样自动翻译；关闭时仍可点工具条上的「翻译」按钮手动触发。
3. 选区保持高亮，结果卡片贴在选区旁（右侧优先，其次左侧、上方、下方），工具条保持原位，两者互不遮挡。
4. 卡片先显示原文（识别完成即出），译文到达后逐段对照展示；可切换「对照 / 仅译文」、切换目标语言重译、复制译文、复制原文、重新翻译、关闭。
5. 标注工具条能力完全保留：翻译卡片是 DOM 浮层，不进入 `exportPng()`，贴图 / 复制 / 保存拿到的仍是原选区（含标注），不受影响。
6. 关闭：卡片打开时 `Esc` 只关卡片（回到选区态）；再按 `Esc` 才取消截图（保持现有行为）。点卡片外不关闭（避免误触丢掉结果），卡片右上角有关闭按钮。

## 3. 总体架构

```
capture 窗口（capture.html / capture.js / shot.css）
  ├─ 选区/标注（现有，不动）
  ├─ #bar 工具条：新增「翻译」按钮（icon: 文/A）
  ├─ #trCard 结果卡片：状态机 off → ocr → translating → done / error
  └─ 调用 window.ClipNestNative.call(...)
        ├─ shotOcr      { dataUrl }                → 本地 OCR（Rust），返回识别文本
        ├─ shotTranslate{ segments, source, target } → 翻译（Rust），仅发送识别出的文字
        └─ navigator.clipboard.writeText（复制译文 / 原文，不进剪贴板历史）
Rust
  ├─ macos_ocr.rs / windows_ocr.rs（platform_ocr）  macOS Vision / Windows WinRT OCR
  ├─ translate.rs  translate.json 配置 + translate-secrets.json 密钥（0600）+ Provider 适配（ureq）
  └─ panel.rs / shot.rs / shortcut.rs / resident.rs / tray.rs / windows_tray.rs：命令注册、翻译模式入口、快捷键、托盘
```

### 3.1 文件落点

| 文件 | 变更 |
| --- | --- |
| `desktop/capture.html` | `#bar` 增加 `#shotTranslate` 按钮；新增 `#trCard` 卡片骨架（顶栏 / 段列表 / 状态栏） |
| `desktop/capture.js` | 翻译状态机、选区变更防抖、调用 `shotOcr` / `shotTranslate`、卡片渲染、复制、Esc 优先级；`pointerdown/move/up/dblclick/keydown` 的 `#bar` 判断追加 `#trCard` |
| `desktop/shot.css` | 卡片样式（复用现有 `shot.css` 变量，浅色 / 深色） |
| `desktop/shot-geom.mjs` | 新增 `cardPlacement(rect, winW, winH, cardW, cardH, barBox, gap)`，与 `toolbarPlacement` 同风格 |
| `desktop/index.html`、`desktop/desktop.mjs` | 设置页新增「截图翻译」分组、快捷键录入（`translate` 动作）、权限行复用；「截图」卡片加「框选后自动翻译」开关 |
| `desktop/registry.mjs` | 无需新增工具（截图是侧栏固定入口）；可选把「截图翻译」加进工具箱搜索项（P1） |
| `src-tauri/src/macos_ocr.rs`、`windows_ocr.rs`、`translate.rs` | OCR 复用已有平台模块；新增 `translate.rs`（配置、密钥文件、Provider、命令） |
| `src-tauri/src/shot.rs` | 新增 `shot_ocr`、`shot_translate` 命令；`screenshot_capture` 增加 `translate: Option<bool>` 参数并注入翻译模式标志 |
| `src-tauri/src/panel.rs` | `generate_handler!` 注册新命令；`start_capture(app, translate: bool)`；`open_main` 允许 `translate` 视图（设置页定位） |
| `src-tauri/src/shortcut.rs` | 新增 `shortcut-translate.json`、`set_translate_shortcut`、`Status.translate` / `translate_error`；与剪贴板 / 截图快捷键互斥 |
| `src-tauri/src/resident.rs`、`tray.rs`、`windows_tray.rs` | 新增 `Signal::ScreenshotTranslate`；托盘菜单加「截图翻译」 |
| `macos/Sources/Ocr.m`、`src-tauri/build.rs` | 已有（v0.18.0 OCR 基线），翻译直接复用，无需改动 |
| `src-tauri/Cargo.toml` | 无需新增依赖：`ureq`、`md-5`、`tempfile`、`serde` 均已在依赖中；不引入 `keyring` |
| `scripts/shot-ui.mjs`、`scripts/shot.test.mjs` | 扩展：卡片定位、翻译状态机桩、复制译文；新增 `translate` / `translateauto` / `translatemode` 场景 |
| `scripts/desktop-ui.mjs`、`scripts/desktop.test.mjs` | 设置页翻译分组断言、剪贴板图片卡片翻译断言、后端符号接线检查 |
| `src-tauri/src/translate.rs` 内 `#[cfg(test)]` | 语言码映射、百度签名、分批、上限、配置清洗、脱敏、错误映射；含 `#[ignore]` 联网冒烟测试 |
| `docs/user-guide.md`、`docs/developer-guide.md`、`README.md` | 补充截图翻译说明与模块表 |

### 3.2 入口

| 入口 | 行为 |
| --- | --- |
| **截图翻译快捷键**（新增，默认 macOS `⌥⇧A` / Windows `Ctrl+Alt+T`，可录入） | `start_capture(app, true)` → 框选后自动翻译（不受「框选后自动翻译」开关影响） |
| 普通截图快捷键 / 侧栏「截图」 / 托盘「截图」 | `start_capture(app, false)` → 框选后按设置决定是否自动翻译；工具条「翻译」按钮始终可手动触发 |
| 托盘 / 菜单栏菜单 | 新增「截图翻译」项 |
| 设置页「截图翻译」分组 | 开始截图翻译按钮（可选） |

快捷键：`shortcut.rs` 当前 `Registration` 已有 `current`（剪贴板）与 `shot` 两个槽位，新增第三个 `translate` 槽位与 `shortcut-translate.json`，沿用 `SAME` / `BUSY` 校验。`resident.rs` 新增 `Signal::ScreenshotTranslate`，与 `Signal::Screenshot` 走同一条 `panel::start_capture` 路径。

## 4. 端到端数据流

1. **框选**：`capture.js` 现有 `enterReady()` 触发。新增 `scheduleTranslate(reason)`：
   - 翻译模式（快捷键进入）或设置 `autoTranslate` 开启 → 250ms 防抖后自动执行；
   - 选区调整（拖拽手柄 / 移动选区结束）→ 400ms 防抖后重新执行；
   - 标注绘制不触发重识别（OCR 用原图，不含标注）。
2. **取原图**：新增 `exportRawPng()`（只用 `baseCanvas` 裁剪，不合成 `annot`），得到选区 PNG data URL，**不落盘**。
3. **OCR**：`native.call('shotOcr', { dataUrl, session })` → Rust `shot_ocr` 解码 PNG（复用 `shot::decode_png`），缩放、OCR、分段，返回 `{ blocks:[{id,text,box,confidence}], lang, width, height }`。
4. **原文先出**：前端把 `blocks` 渲染进卡片（`translating` 状态，译文位显示占位），同时记录 `session`。
5. **翻译**：已配置服务时 `native.call('shotTranslate', { dataUrl, session, source, target, blocks })`（或只传 `texts`，避免重复 OCR）→ Rust 按 Provider 调用 → 返回 `{ segments:[{id,text}], detectedSource, provider }`。未配置则停在 `done` 的「仅原文」态，卡片显示「尚未配置翻译服务 · 去设置」。
6. **渲染**：逐段对照；`session` 不匹配的回包直接丢弃（重新框选、切换语言、关闭卡片都会递增 `session`）。
7. **操作**：复制译文 → `native.call('copyPrivate', { text })`（现有命令，带排除标记，不进剪贴板历史）；复制原文同理；切换目标语言 → 只重发 `shotTranslate`；「重新翻译」→ 同一选区重跑 OCR + 翻译。
8. **收尾**：`shotCopy` / `shotPin` / `shotSave` / `shotCancel` 前递增 `session` 并取消在途结果；`shotCancel` 关闭浮层，无需额外释放（OCR 输入只在命令调用期间存在）。

## 5. 文字识别（OCR）

### 5.1 引擎

| 平台 | 引擎 | 说明 |
| --- | --- | --- |
| macOS 13+ | Vision `VNRecognizeTextRequest` | `recognitionLevel = accurate`、`usesLanguageCorrection = true`、`automaticallyDetectsLanguage = true`；候选语言 `zh-Hans, zh-Hant, en-US, ja-JP, ko-KR`；离线 |
| Windows 10 1803+ | `Windows.Media.Ocr` | `OcrEngine::TryCreateFromLanguage`，失败回退 `TryCreateFromUserProfileLanguages`；中文需系统语言包，缺失时卡片提示安装 |

- **macOS**：`macos/Sources/Ocr.m` 提供 C 接口（`cn_ocr_png(const uint8_t*, size_t, char** out_json)`）：`CGImageSourceCreateWithData` 建图 → `VNImageRequestHandler` 执行 → 遍历 `VNRecognizedTextObservation` 取 `topCandidates(1)` 的 `string/confidence`，坐标由 Vision 的左下归一化转成左上归一化后输出 JSON。`build.rs` 用 `cc` 编译并链接 `Vision`、`CoreGraphics`、`ImageIO`、`Foundation`；cargo 按 arm64 / x86_64 各编一次，通用二进制自然成立。与现有 `Thermal.m` 的 Objective-C 风格一致。
- **Windows**：`windows` crate 的 `Media_Ocr`、`Graphics_Imaging`、`Globalization`、`Storage_Streams`、`Foundation`。PNG 字节 → `InMemoryRandomAccessStream` → `BitmapDecoder` → `SoftwareBitmap`（非 Bgra8 时转换）→ `OcrEngine.RecognizeAsync` → `Lines`。在 `spawn_blocking` 线程先 `RoInitialize(RO_INIT_MULTITHREADED)`，异步 `.get()` 阻塞等待。
- 不引入 Tesseract / 在线 OCR 作为首版依赖；P2 可在设置里增加「识别引擎：系统 OCR / 百度 OCR」。

### 5.2 预处理与段落合并

- 输入是选区原图：最长边 > 2000px 时等比缩小（`image` crate，已有依赖）；小于 16×16 直接视为无效选区。
- 行 → 段：按 `box.y` 升序；相邻行满足「垂直间隙 ≤ 0.7 × 平均行高、水平重叠 ≥ 0.3 × 较窄行宽、上一行不以句末标点（`。！？.!?：:`）结尾」则合并；纯标点行并入相邻段；每段保留 `box` 与原始行。
- 上限：行数 > 120 或总字符 > 8000 时截断并提示「选区文字过多，仅翻译前 N 段」。

### 5.3 语言检测（本地）

按 Unicode 字符块统计：含假名 → `ja`；含谚文 → `ko`；汉字占比 > 30% 且无假名 → `zh-Hans`；西里尔 → `ru`；其余 → `en`。结果作为 `detectedSource` 展示，并参与目标语言 `auto` 解析（中↔英互译：源为 `zh-*` → `en`，否则 → `zh-Hans`）。

## 6. 翻译服务

### 6.1 适配器模型（`translate.rs`）

```rust
pub struct Segment { pub id: usize, pub text: String }
pub struct TranslateInput { pub segments: Vec<Segment>, pub source: Lang, pub target: Lang }
pub struct TranslateOutput { pub segments: Vec<(usize, String)>, pub detected_source: Option<Lang> }

pub enum TranslateError {
    NotConfigured, InvalidConfig(String), Auth, RateLimited, Quota,
    Timeout, Network, BadResponse, TextTooLong, UnsupportedLang, Server, Cancelled,
}
```

- 内部语言码：`auto | zh-Hans | zh-Hant | en | ja | ko | fr | de | es | ru | pt | it | ar | th | vi`；每个 Provider 自带映射（百度 `zh/en/jp/kor/fra/...`、DeepL `ZH/EN/JA/...`、微软 `zh-Hans/en/ja/...`、有道 `zh-CHS/zh-CHT/en/...`）。
- 段落对齐：支持多段的（DeepL `text[]`、微软 `[{Text}]`）直接数组；单段接口（百度、有道、腾讯、阿里）用 `\n\n` 拼接后拆回，段数不符时降级为整块译文展示；OpenAI 兼容用「输入 JSON 字符串数组，只输出同长度同顺序 JSON 数组」的提示词，解析失败同样降级。
- 分批：按 Provider 上限贪心分批、串行、保序；默认单批 ≤ 3000 字节（百度 6000 字节上限保守取半）。
- HTTP：`ureq`（已在两平台依赖中），沿用 `panel.rs::fetch_version` 的 `spawn_blocking` + `timeout_global` 写法；Windows 走 `native-tls` + `PlatformVerifier`。连接超时 5s，总超时取设置（默认 15s，范围 5–60s）。
- 安全：禁用跨 host 重定向；接口地址必须 `https://`，仅 `localhost` / `127.0.0.1` 允许 `http://`；响应体上限 1 MB。

### 6.2 Provider 清单

| 类型 | 默认接口地址 | 鉴权 | 额外字段 | 阶段 |
| --- | --- | --- | --- | --- |
| OpenAI 兼容（`openai`） | 填根地址（后端自动追加 `/chat/completions`），如 DeepSeek `https://api.deepseek.com/v1`、通义 `https://dashscope.aliyuncs.com/compatible-mode/v1`、Kimi `https://api.moonshot.cn/v1`、硅基流动 `https://api.siliconflow.cn/v1`、OpenAI `https://api.openai.com/v1` | `Authorization: Bearer <key>` | 模型名（必填） | 已实施 |
| 免密钥通道（默认，`free`） | 先请求 `https://translate.googleapis.com/translate_a/single`，失败整体回退 `https://api.mymemory.translated.net/get` | 无 | 无 | 已实施 |
| DeepL | `https://api-free.deepl.com/v2/translate`（Free，密钥 `:fx` 后缀）/ `https://api.deepl.com/v2/translate`（Pro），可在设置填写自定义地址 | `Authorization: DeepL-Auth-Key <key>` | 无 | 已实施 |
| 百度翻译 | `https://fanyi-api.baidu.com/api/trans/vip/translate` | `sign = md5(appid + q + salt + key)`（`md-5` 已有） | AppID | 已实施 |
| 微软 Translator | `https://api.cognitive.microsofttranslator.com/translate?api-version=3.0` | `Ocp-Apim-Subscription-Key` | Region | P1 |
| 有道智云 | `https://openapi.youdao.com/api` | `sign = sha256(appKey + truncate(q) + salt + curtime + appSecret)` | AppKey | P1 |
| 腾讯云 TMT | `https://tmt.tencentcloudapi.com` | TC3-HMAC-SHA256 | SecretId / SecretKey / Region | P2 |
| 阿里云机器翻译 | `https://mt.cn-hangzhou.aliyuncs.com` | RPC HMAC-SHA1 | AccessKeyId / AccessKeySecret | P2 |

「OpenAI 兼容」优先做：one-api / new-api / LiteLLM 等自建网关都兼容它，一个适配器覆盖大多数自建与中转场景，不需要自定义 HTTP 模板。

### 6.3 错误映射

| 情况 | 内部错误 | 卡片文案 | 可重试 |
| --- | --- | --- | --- |
| 未配置 / 密钥为空 | `NotConfigured` | 尚未配置翻译服务 · 去设置 | 否 |
| 401 / 403 / 百度 `54001` | `Auth` | 密钥无效或无权限，请到设置检查 | 否 |
| 429 / 百度 `54003` | `RateLimited` | 请求过于频繁，请稍后重试 | 是 |
| 余额不足（百度 `54004`、DeepL `456` 等） | `Quota` | 翻译服务额度不足 | 否 |
| 连接失败 / DNS / TLS | `Network` | 无法连接翻译服务，请检查网络或接口地址 | 是 |
| 超时 | `Timeout` | 翻译服务响应超时 | 是 |
| 5xx | `Server` | 翻译服务暂时不可用 | 是 |
| 响应无法解析 / 缺字段 | `BadResponse` | 翻译服务返回了无法识别的结果 | 是 |
| 文本过长 | `TextTooLong` | 选区文字过多，请缩小范围 | 否 |
| 语言不支持 | `UnsupportedLang` | 当前服务不支持该语言对 | 否 |

错误文案不带响应体原文与请求头；日志只记 `provider + 状态码 + 错误类别`。失败时保留原文，卡片底部显示错误条 + 「重试」+「去设置」。

## 7. 设置页与配置持久化

### 7.1 设置页 UI（`desktop/index.html`「设置」）

最终实现放在设置页「通用」与「剪贴板」之间的 **「截图翻译」** 分组（`#translateSettings` 卡片），字段与交互如下：

```
截图翻译
┌──────────────────────────────────────────────────────────────┐
│ 截图翻译快捷键     [ ⌥⇧A ]  (点按录入)                       │
│ 框选后自动翻译                                [ 开关 ]        │
│ 目标语言           [ 自动（中↔英）▾ ]                        │
│ 默认显示方式       [ 对照 ▾ ]                                │
│ 翻译服务           [ 免密钥通道（默认）▾ ]                   │
│   ── 仅自备密钥通道显示 ──                                   │
│   接口地址         [ https://api.deepseek.com/v1 ]           │
│   模型             [ deepseek-chat ]      (仅 OpenAI 兼容)    │
│   APP ID           [            ]         (仅百度)           │
│   API 密钥         [ •••••••• ] [保存密钥] [清除密钥]         │
│                    已保存 ••••5678（只显示末四位）            │
│ [保存设置] [测试翻译]            保存状态 / 测试结果          │
│ 截图与识别在本机离线完成；翻译时只发送识别出的文字。          │
└──────────────────────────────────────────────────────────────┘
```

- 翻译服务选项：`free` 免密钥通道（默认，Google 优先、失败回退 MyMemory）、`openai`（OpenAI 兼容：DeepSeek / 通义 / OpenAI 等）、`deepl`、`baidu`。切换时按 `data-translate-provider` 显隐对应行（`.setting-row[hidden]{display:none}`）。
- **自动翻译开关点按即保存**（`saveTranslateConfig({quiet:true})`），保存失败恢复开关；目标语言、默认显示方式、翻译服务与各输入框点「保存设置」才写入 `translate.json`。
- 校验（后端 `validate_config`）：OpenAI 兼容必填模型与接口地址；接口地址仅允许 `https://` 或 `http://localhost|127.0.0.1|::1`；百度必填 APP ID；自备密钥通道未保存密钥时翻译报「尚未配置翻译密钥，请在设置中填写，或改用免密钥通道」。
- **保存密钥**会先保存当前表单配置，再调 `translate_secret_set`；**清除密钥**仅在已保存配置的 provider 与当前表单一致且 `hasKey` 时可用；**测试翻译**先保存当前表单再调 `translate_test`（翻译固定样例）。
- 快捷键录入复用 `recording = 'shot'` 机制，新增 `recording = 'translate'`，调 `set_translate_shortcut`，失败显示 `translateError`。
- 默认快捷键：截图翻译 macOS `⌥⇧A`（`Alt+Shift+KeyA`）/ Windows `Ctrl+Alt+T`，各有备选回退；普通截图仍为 `⇧⌘A` / `Ctrl+Alt+A`，三组快捷键互斥。
- 截图翻译复用现有 `shotPermission`（屏幕录制）授权状态，不新增权限项。

### 7.2 存储位置与结构

非敏感配置写 `dirs::data_dir()/app.clipnest.mac/translate.json`（Windows 为 `app.clipnest.windows`），与 `notes.json`、`shortcut*.json` 同目录，沿用 `shortcut.rs::persist_to` 的 `NamedTempFile` + `persist` 原子写，Unix 权限 0600。

```json
{
  "version": 1,
  "autoTranslate": false,
  "provider": "free",
  "endpoint": "",
  "model": "",
  "appId": "",
  "source": "auto",
  "target": "auto",
  "timeoutSec": 15,
  "defaultMode": "compare"
}
```

- 目录取 `dirs::data_dir()/env!("CLIPNEST_IDENTIFIER")/`（macOS `app.clipnest.mac`，Windows `app.clipnest.windows`），与 `notes.json`、`shortcut*.json` 同目录；`persist_atomic` 用 `tempfile::NamedTempFile::new_in` + Unix 0600 + `persist` 原子写。
- 读取时字段缺失用 `#[serde(default)]` 回退默认值；未知 provider 回退 `free`，`timeoutSec` 夹在 5–60，`defaultMode` 仅接受 `compare` / `translated`（`sanitize_config`）。
- `autoTranslate` 默认 `false`、`defaultMode` 默认 `compare`；「截图翻译」快捷键进入截图窗口时始终自动翻译，不受该开关影响。
- 截图翻译快捷键存 `shortcut-translate.json`，不放进 `translate.json`。

### 7.3 密钥存储

密钥不写入 `translate.json`、不写 localStorage、不写日志、不回传前端明文。

| 平台 | 存储 | 说明 |
| --- | --- | --- |
| macOS / Windows | `translate-secrets.json`（与 `translate.json` 同目录） | JSON 对象 `{ "openai": "...", "deepl": "...", "baidu": "..." }`，只保存已配置的通道 |

- **最终实现未使用系统钥匙串**：离线环境没有 `keyring` crate 缓存，改用独立密钥文件：`persist_atomic` 原子写，Unix 下临时文件与结果文件均为 0600（仅当前用户可读），Windows 放在用户数据目录 `app.clipnest.windows` 下。这是有意的取舍：不引入新依赖，但密钥保护强度低于系统钥匙串，设置页说明中应如实告知。
- 只接受 `openai` / `deepl` / `baidu` 三个通道的密钥；`free` 不需要密钥，保存时报「该翻译通道不需要密钥」；空密钥报错不落盘；`translate_secret_clear` 删除对应键后重写文件。
- `translate_config_get/set` 返回 `ConfigView { ...配置, hasKey, keyHint }`，`keyHint` 只显示末四位（`••••3f9a`，长度 ≤ 4 时仅显示 `••••`）；按 provider 分别保存，切换服务不用重填。

### 7.4 命令清单（`panel.rs` 注册）

| 命令 | 入参 | 出参 | 说明 |
| --- | --- | --- | --- |
| `translateConfigGet` | — | 脱敏配置 + `hasKey/keyHint` | 设置页打开时调用 |
| `translateConfigSet` | 非敏感字段 | 校验结果 | 不接收密钥 |
| `translateSecretSet` | `{provider, secret}` | 更新后的 `ConfigView` | 写 `translate-secrets.json`（0600 原子写） |
| `translateSecretClear` | `{provider}` | 更新后的 `ConfigView` | 删对应通道密钥 |
| `translateTest` | —（读取已保存配置） | `{segments, detectedSource, provider}` | 用已保存配置翻译固定样例；设置页会先保存表单再调用 |
| `translateText` | `{segments, source?, target?}` | `{segments, detectedSource, provider}` | 剪贴板图片卡片翻译入口；上限 80 段 / 8000 字 |
| `shotOcr` | `{dataUrl}` | 识别文本（`String`） | 复用 `platform_ocr::recognize` 离线 OCR；不落盘 |
| `shotTranslate` | `{segments, source?, target?}` | `{segments, detectedSource, provider}` | 仅把识别出的文字发给翻译服务 |
| `screenshotCapture`（现有） | 增加可选 `translate` | — | `true` 时为翻译模式 |
| `openMain`（现有） | `view: "settings"` | — | 卡片「去设置」先 `shotCancel` 再打开设置；新增 `translate` 视图定位到截图翻译分组 |

## 8. 结果卡片与状态机

### 8.1 卡片结构（`capture.html` 内新增 `#trCard`）

```
┌──────────────────────────────────────────────┐
│ 自动检测 → 简体中文 ▾    [对照]  [复制] [×]  │  ← 顶栏
├──────────────────────────────────────────────┤
│ 原文 1（12.5px，次要色，可选中）              │  ← 段 1 原文
│ 译文 1（15px，主文字，可选中）                │  ← 段 1 译文
│                                              │
│ 原文 2                                       │
│ 译文 2                                       │
├──────────────────────────────────────────────┤
│ 已由 DeepSeek 翻译 · 1.2s    [重新翻译] [复制译文] │ ← 状态/操作栏
└──────────────────────────────────────────────┘
```

- 宽度 380px（窄屏夹到 `min(380, 屏宽-32)`），最大高度 `屏高 - 80px`，内部滚动；样式沿用 `shot.css` 的浅色 / 深色变量。
- 定位：新增 `cardPlacement`：优先选区右侧 12px（垂直与选区顶对齐并夹在屏内）；右侧放不下试左侧；两侧都放不下试选区上方（工具条上方再上移 8px）→ 下方。工具条与卡片都按 `window.innerWidth/Height` 夹紧。
- 层级：卡片 `z-index` 高于遮罩与工具条；`pointerdown/move/up/dblclick` 命中 `#trCard` 时不触发选区逻辑（与现有 `#bar` 判断并列）；`wheel` 在卡片内滚动不冒泡。
- 导出隔离：`exportPng()` 只用 `baseCanvas` + `annot`，卡片 DOM 天然不进图；卡片打开时按 Enter 仍执行现有「复制并完成」，但若焦点在卡片按钮上则按钮优先。
- 长文本：段列表在卡片内滚动，顶栏 / 底栏吸顶吸底。
- 加载态：OCR 中显示「正在识别文字…」骨架；OCR 完成、翻译未回时原文可见、译文位显示占位点；无文字显示「未识别到文字」+「重新框选」。
- 未配置服务：原文照常展示，译文区显示「尚未配置翻译服务」+「去设置」。
- 复制译文：主按钮，`copyPrivate` 写回，toast「已复制译文」；`closeAfterCopy` 为真时复制后关闭卡片（不关闭截图浮层）。
- 模式切换：顶栏「对照 / 仅译文」切换，状态记在内存（不写配置；默认值来自 `defaultMode`）；目标语言下拉切换后只重发 `shotTranslate`，不改设置默认值。

### 8.2 前端状态机（`capture.js`）

```
trState: off → ocr → translating → done
                 ↘ error（可重试，保留原文）
session: 自增整数；任何新请求、选区变更、关闭卡片、完成截图都递增
```

- `scheduleTranslate(delay)`：`clearTimeout` 后设置定时器；`autoTranslate` 关闭且非翻译模式时只由「翻译」按钮触发。
- `runTranslate()`：`session = ++trSeq`；`exportRawPng()` → `shotOcr` → 渲染原文 → 已配置则 `shotTranslate` → 渲染译文；每个 `await` 后检查 `session` 未变才继续。
- 选区变化钩子：`finishDrag`（调整大小 / 移动结束）与 `enterReady` 调用 `scheduleTranslate(400/250)`；`resetSelection`、`cancelAll`、`copyAndFinish`、`pinNow`、`savePng` 调 `cancelTranslate()`（`++trSeq`、清定时器、隐藏卡片）。
- 标注绘制不触发重识别：OCR 用 `exportRawPng()`，标注只影响导出。
- 防抖期间用户继续拖动，不会发出多余 OCR / 翻译请求。

## 9. 异常情况处理

| # | 场景 | 处理 |
| --- | --- | --- |
| 1 | macOS 未授权屏幕录制 | 沿用现有 `shot_permission` 流程，截图前即提示；翻译不新增权限 |
| 2 | 抓屏失败 | 现有 `shot::alert("无法截图", ...)`，不变 |
| 3 | 选区过小（< 16×16 或 < 8px 边） | 不触发翻译，提示「选区太小」；仍可正常截图 |
| 4 | 仅主显示器（现有约束） | 与现有截图一致，不扩展；文档说明 |
| 5 | 选区原图过大（4K） | 最长边缩到 2000px 再 OCR；`dataUrl` 只传一次 |
| 6 | OCR 无结果 | 卡片「未识别到文字」+「重新框选」，不调翻译 |
| 7 | 识别语言错 | 顶栏可手动指定源语言重译 |
| 8 | Windows 缺中文 OCR 语言包 | 回退用户语言；仍失败提示「请在 Windows 设置 → 时间和语言 → 语言中安装中文语言包」 |
| 9 | 未配置服务 / 密钥为空 | 原文照常展示；译文区「尚未配置翻译服务 · 去设置」 |
| 10 | 密钥错误 / 无权限（401/403） | 「密钥无效或无权限」+ 重试 + 去设置；不自动重试 |
| 11 | 限流 429 / 5xx | 提示 + 重试按钮；不自动重试 |
| 12 | 断网 / 超时 | 「无法连接翻译服务 / 响应超时」+ 重试；保留原文与选区 |
| 13 | 响应格式异常 / 段落数不符 | 整块降级展示译文；仍失败归 `BadResponse` |
| 14 | 文本超长 / 段落过多 | 超 8000 字截断提示；按 Provider 上限分批串行 |
| 15 | 不支持的语言对 | 提示并回退默认目标语言（中↔英）一次 |
| 16 | 用户重新框选 / 调整选区 / 关闭时请求在途 | `session` 失效，结果丢弃，不弹错误 |
| 17 | 复制译文触发自身剪贴板监听 | `copyPrivate` 带排除标记，不产生重复历史 |
| 18 | 配置损坏 / 密钥文件不可写 | 配置或密钥文件读取失败回退默认值 / 空密钥；密钥写入失败整次保存报错，不写进 `translate.json`；密钥文件权限设为 0600（Windows 为用户数据目录） |
| 19 | 快捷键冲突（剪贴板 / 截图 / 翻译三者互斥） | 沿用 `shortcut.rs` 的 `SAME` / `BUSY` 校验，保留旧值并提示 |
| 20 | 翻译卡片打开时按 Esc / Enter / 双击 | Esc 只关卡片；Enter / 双击保持现有「复制并完成」，卡片按钮点击优先 |
| 21 | 服务返回内容含 HTML / 脚本 | 一律 `textContent` 纯文本渲染 |

## 10. 隐私、性能与并发

- **本机处理**：翻译链路新增的 OCR 输入（`dataUrl`）只在命令调用期间存在于内存，不新增临时文件；现有截图 `source.png` 行为不变（应用退出/取消时清理）。
- **网络边界**：只有触发翻译（或测试连接）才发请求，请求体只含识别出的文字；不发送图片、设备标识。设置页明确告知会发送文字。
- **密钥**：只在 Rust 侧读取并放入请求头；不出现在前端状态、日志、错误信息中。
- **性能目标**：OCR 0.2–1.5s；翻译 0.3–3s；端到端 < 3s（常见选区）。OCR 与翻译都在 `spawn_blocking`，不阻塞 WebView 主线程；翻译期间标注工具条仍可用。
- **并发**：同一时刻只保留一个 `session` 的请求；`ureq` 超时上限 15s，结果不落库。
- **缓存**：P1 可加「最近一次结果」内存缓存（键：选区图 SHA-256 + 语言对 + provider 配置哈希），不落盘。

## 11. 实施阶段

**P0（首版）**

1. `translate.rs`：配置读写（`translate.json`）、密钥文件（`translate-secrets.json`）、免密钥通道 + OpenAI 兼容 / DeepL / 百度、错误映射、`translateTest`。
2. `ocr.rs`：macOS `Ocr.m`（Vision）+ Windows WinRT OCR；段落合并、语言检测；单测。
3. `shot.rs` / `panel.rs`：`shotOcr`、`shotTranslate`、`screenshot_capture(translate)`；`openMain` 支持 `translate` 视图。
4. `capture.html/js/css`：工具条「翻译」按钮、`#trCard`、状态机与防抖、卡片定位（`cardPlacement`）。
5. `shortcut.rs` / `resident.rs` / 托盘：截图翻译快捷键与菜单项。
6. 设置页「截图翻译」分组 + 自动翻译开关 + 快捷键录入。
7. 测试：`scripts/shot-ui.mjs` 扩展、`scripts/shot.test.mjs` 加 `cardPlacement`、`scripts/translate.test.mjs`；`node scripts/check.mjs` 通过；文档补充。

**P1**

- 贴图右键菜单「翻译」（`pin.js` 用 `shotPinImage` 取图 → 复用 `shotOcr` / `shotTranslate`，在贴图窗口内显示卡片或新开小窗）。
- 剪贴板历史图片条目「翻译」入口。
- 微软 / 有道 Provider、翻译缓存、并排对照模式、侧栏独立「截图翻译」入口、`registry.mjs` 搜索项。

**P2**

- 腾讯云 / 阿里云 Provider、流式译文、OCR 引擎可选（系统 / 百度 OCR）、翻译历史（仅文字，可选加密）。

## 12. 验证计划

- **Rust 单测**（`cargo test`）：段落合并、语言检测、语言码映射、Provider 请求构造与响应解析（`Provider` 注入 mock transport 或本地 `TcpListener` stub）、错误映射、配置脱敏、配置损坏回退、快捷键三槽位互斥。
- **前端测试**：扩展 `scripts/shot-ui.mjs`（无头浏览器 + `ClipNestNative` 桩）：框选 → 自动翻译 → 原文 → 译文 → 对照渲染 → 复制译文调用 `copyPrivate` → 未配置态 → 401/超时错误态 → 调整选区丢弃旧结果 → 卡片不进导出图。
- **几何单测**：`scripts/shot.test.mjs` 增加 `cardPlacement`（右侧 / 左侧 / 上方 / 下方 / 贴边夹紧 / 与工具条避让）。
- **实机验收**：macOS 首次录屏授权与拒绝、Retina 2x；Windows 125% / 150% 缩放、无中文 OCR 语言包；长文本滚动；断网；错误密钥；限流；贴图与二次编辑不受卡片影响。
- **CI**：`node --test scripts/shot.test.mjs scripts/translate.test.mjs`；Rust 测试双平台跑。

## 13. 风险与取舍

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 系统 OCR 对竖排、手写、艺术字、低对比度文字效果差 | 识别不全或错字 | 首版接受；提供重新框选与语言切换；P2 可换引擎 |
| 自动翻译每次框选都触发请求 | 误触发 / 费用 | 默认开启但 250ms 防抖；选区调整重新识别；设置可关；翻译模式快捷键独立 |
| 卡片遮挡选区内容 | 看不到原文 | 优先右侧/左侧，空间不足放上下；卡片可关闭；可拖动（P1） |
| 卡片与标注工具条重叠 | 点不到按钮 | `cardPlacement` 读取工具条矩形避让；实测覆盖四角与全屏选区 |
| 现有截图仅覆盖主显示器 | 多屏用户需在主屏截图 | 与现有截图行为一致，不在本次范围 |
| Windows GDI 抓不到 DRM 窗口 | 选区黑屏 | 属系统保护，提示无法截取该内容 |
| 翻译服务差异大（语言码、批量、限额） | 适配成本 | 统一 `Provider` trait 与错误枚举；首批只做三家 |
| 密钥文件而非系统钥匙串 | 本机其他同用户进程理论上可读该文件 | 文件 0600 且与 `translate.json` 分开存放、前端只回传 `hasKey/keyHint`；在设置页与交付说明中如实告知；后续可换回系统钥匙串 |
| `capture.js` 已有 1400+ 行 | 改动回归风险 | 翻译逻辑独立成函数块；新增 `#trCard` 判断集中到 `isOverlayUI(target)`；跑 `shot-ui.mjs` 全量回归 |

## 14. 实施结果（最终落地）

> 以代码为准：`src-tauri/src/translate.rs`、`shot.rs`、`shortcut.rs`、`desktop/capture.js`、`desktop/desktop.mjs`、`clipboard.js`。

### 14.1 已落地能力

| 能力 | 说明 |
| --- | --- |
| 剪贴板图片卡片翻译 | 图片 OCR 完成后卡片内出现「翻译」按钮 → 调 `translate_text` → 译文内嵌显示；支持复制译文、重新翻译、展开/收起、关闭；进行中与失败状态有明确提示 |
| 截图翻译 | ① 设置页「截图翻译」快捷键（macOS `⌥⇧A` / Windows `Ctrl+Alt+T`）、托盘/菜单栏「截图翻译」、侧栏 `screenshot_capture(translate: true)` 进入翻译模式；② 截图窗口内工具条「翻译」按钮或 `Ctrl+T` 手动触发；③ 开启「框选后自动翻译」时，普通截图框选完成也会自动翻译 |
| 结果卡片 | 框选（或调整选区 / 重新框选）后在选区旁显示：优先选区右侧（`cardPlacement` 定位、避开工具条、夹在窗口内），其次左侧 / 上下；顶栏「对照 / 仅译文」切换、复制译文、复制原文、重新翻译、关闭；状态栏显示翻译服务（免密钥通道 / 自备通道）；失败保留原文并可重试；空结果显示「未在选区中识别到文字」且不请求翻译、禁用复制 |
| 事件隔离 | 卡片内 `mousedown / mousemove / dblclick` 被忽略，右键不拦截（保留系统菜单），卡片外右键仍重置选区并关卡片；`Esc` 先关卡片、再按才取消截图；`Ctrl+T` 重新 OCR + 翻译 |
| 隐私边界 | OCR 在本机完成（macOS Vision / Windows WinRT 离线），选区原图 `exportRawPng()` 仅在内存中传给 `shot_ocr`；只有识别出的文字发给翻译服务 |
| 翻译通道 | 默认 `free`（Google `translate.googleapis.com/translate_a/single` 优先，任何失败整体回退 `api.mymemory.translated.net/get`）；可选 `openai`（`{endpoint}/chat/completions`，JSON 数组批量翻译）、`deepl`（Free / Pro 地址，`DeepL-Auth-Key`）、`baidu`（`fanyi-api.baidu.com`，`sign = md5(appid+q+salt+key)`，APP ID + 密钥） |
| 语言与上限 | 内部码 `auto` / `zh-Hans` / `zh-Hant` / `en` / `ja` / `ko` / `fr` / `de` / `es` / `ru`；`auto` 目标：源为中文 → 英，其他 → 简体中文；`MAX_SEGMENTS = 80`、`MAX_TOTAL_CHARS = 8000`，按 provider 限额分批保序，空段占位不请求 |
| 快捷键 | `shortcut.rs` 三槽位互斥：剪贴板 / 截图 / 翻译；`Status` 增 `translate`、`translate_error`；`shortcut-translate.json`；macOS 翻译默认 `Alt+Shift+KeyA`，回退 `Alt+Shift+KeyT` / `Control+Shift+KeyX` / `Meta+Shift+KeyD`；Windows 默认 `Control+Alt+KeyT`，回退 `Control+Shift+KeyT` / `Alt+Shift+KeyT` / `Control+Shift+KeyD`；macOS 截图回退改为 `Control+Shift+KeyA` / `Meta+Shift+KeyS` / `Alt+Shift+KeyX`，默认截图键仍 `Meta+Shift+KeyA` |

### 14.2 与评审稿的差异清单

- 不新增 `secret.rs` / `ocr.rs` / `CC` 依赖：OCR 复用 v0.18.0 的 `platform_ocr`，翻译新增单一 `translate.rs`。
- 密钥存 `translate-secrets.json`（0600 私有文件）而不是系统钥匙串，原因见 7.3。
- 免密钥通道是默认服务，自备密钥通道是可选项；设置页没有「源语言」「超时」「区域」输入（配置里保留 `source`、`timeoutSec` 默认值）。
- `translate_test` 不带表单参数，而是用已保存配置测试；设置页在点击「测试翻译」前先保存当前表单。
- 卡片复制走 `navigator.clipboard.writeText`，不经过 `copyPrivate`。
- Windows 路径与快捷键只通过界面模拟与 Rust 单测覆盖，未在 Windows 实机运行。

### 14.3 测试与验证（macOS arm64 实测）

- `node --test scripts/clipboard.test.mjs scripts/desktop.test.mjs scripts/shot.test.mjs scripts/release.test.mjs scripts/soak-report.test.mjs`：53 项全部通过。
- `node scripts/desktop-ui.mjs`：6/6（macOS / Windows × 工具箱 / 快捷键剪贴板 / 菜单栏面板），含剪贴板图片卡片翻译与设置页翻译分组整段交互。
- `node scripts/shot-ui.mjs`：19/19，含新增 `translate`（手动触发、卡片定位与避让、复制、事件隔离、对照/仅译文、Esc 优先级、Ctrl+T、翻译失败重试、OCR 失败、空结果）、`translateauto`、`translatemode`。
- `node scripts/check.mjs`：全部通过。
- `cargo test --manifest-path src-tauri/Cargo.toml`：77 passed / 0 failed / 1 ignored。
- 联网冒烟：`cargo test --manifest-path src-tauri/Cargo.toml live_free_channel -- --ignored --nocapture` 通过（英译中两段、中译英、auto 两个方向，约 2.1s，真实走通 Google / MyMemory 免密钥通道）。
- 打包：`CLIPNEST_OUT=... bash macos/scripts/build-macos.sh` 生成可安装 DMG / zip（见 `clipnest/release/ocr/`）。

