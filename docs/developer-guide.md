# ClipNest 开发者指南

技术栈：Tauri 2 + Rust + 原生 JS（无前端框架），目标平台 macOS 13+ 与 Windows x64。版本唯一数据源为根目录 `version.json`（当前 v0.19.0）。用户向说明见 [用户指南](user-guide.md)。

## 1. 架构

同一个可执行文件有两种运行方式：

- **常驻进程（resident）**：通常启动时建立原生菜单栏（macOS）/系统托盘（Windows）、全局快捷键与剪贴板采集线程。登录启动或传入 `--background` 时只保留常驻端；手动启动会自动展开面板。退出常驻端即停止监听。
- **面板进程（panel）**：常驻端最多启动一个 `--panel` 子进程，承载单个 Tauri WebView（悬浮窗与主界面）。父进程通过匿名管道发送显示、收起、设置及历史变化信号；管道不传输剪贴板内容，不监听网络端口。常驻端退出时管道关闭，面板随之收起；关闭窗口只是收起面板，有文件任务写入时等任务结束再回收面板进程。

数据与并发要点：

- 两个进程各自打开同一 SQLite 历史库；采集与写库之间只排队一条待写入记录，写入与淘汰在同一事务中完成。历史最多 100 条，并有总字节上限与重复内容去重（重复复制刷新已有条目而非新增）；每个数据库连接页缓存目标 512 KiB，图片原始字节直接写入 BLOB，预览缩略图按需串行生成（缓存最多 12 张，解码预算 96 MiB）。
- macOS 剪贴板监听为自适应轮询 `NSPasteboard.changeCount`（活跃时约 180 ms，空闲降频）；Windows 用 `WM_CLIPBOARDUPDATE` 事件监听，托盘复用 Tauri 消息循环，不预建 WebView。
- 系统监控为按需单次采样：页面可见时采样后等 2 秒再请求，切出/隐藏/关闭即停止续订、清空曲线并丢弃在途结果。
- 归档任务在工作线程运行，解压前做安全预检（条目数、解压后总大小、路径穿越等），任务支持进度上报与取消；页面通过 `window.ClipNestNative.call` 调用 Tauri 命令。
- 诊断导出为脱敏版本，不包含剪贴板与密码本内容。

### 模块地图（`src-tauri/src/`）

| 模块 | 职责 |
| --- | --- |
| `main.rs`、`resident.rs` | 区分常驻/面板进程，管理采集与写库线程，传递状态通知 |
| `tray.rs`、`macos.rs` | macOS 菜单栏、监听事件、窗口位置、登录项（`SMAppService`） |
| `windows_tray.rs`、`windows.rs`、`windows_files.rs` | Windows 托盘、登录项（Run 键）、剪贴板通知、归档与文件定位 |
| `shortcut.rs`、`monitor.rs` | 快捷键注册/持久化（`shortcut.json`）、快照按需采样、常驻端后台 CPU 趋势（每 2 秒、保留 5 分钟，`Signal::Trend` 推送面板） |
| `panel.rs` | Tauri 窗口、命令注册、更新检查、面板进程回收 |
| `notes.rs` | 本机密码本 `notes.json` 读写与回填顺序（账号 → 切换密码框 → 密码） |
| `shot.rs` | 截图流程：临时文件、选区/编辑/固定窗口登记与销毁、贴图二次编辑写回、关闭全部贴图、PNG 解码、复制与另存为 |
| `pasteboard.rs` | macOS 剪贴板格式、隐私标记、原始内容写回 |
| `clipboard.rs` | 面板查询、固定、清理、复制与本机导出 |
| `history.rs` | SQLite 读写、搜索、缩略图、100 条与字节上限、去重 |
| `tools.rs`、`macos_files.rs` | 文件选择、归档接口（预检/进度/取消）、分块哈希、macOS 压缩解压与访达定位 |

前端：`desktop/` 为桌面入口、工具注册表（`registry.mjs`，入口与导航共享顺序与快捷键；新增工具先在此注册名称、关键词、图标与本地脚本，页面按需载入并监听 `toolbox-change`）、设置页、系统监控、密码本（`notes.js`）、截图选区与标注/贴图（`capture.*`、`pin.*`、`shot.css`、`shot-geom.mjs`）、悬浮窗（`popup.js`）。`ui.js`、`clipboard.js` 由网页与桌面共用；`tools.js` 为常用工具前端逻辑；`release.js` 为无依赖发布辅助（解析 GitHub 链接、比较版本、读 `version.json` 检查更新，安装包内走原生通道）；`config.js` 为发布配置（`name`/`version`/`repo`/`pagesUrl`，当前 `repo: 'chao-a-chao/clipnest'`）。

平台差异：按平台区分的系统操作放在 Rust 适配模块，长耗时任务进入工作线程；Windows 历史与平台隔离，归档走 `FileTools` 接口；macOS 透明贴图窗口依赖 `macOSPrivateApi` 私有 API；macOS 温控经 XPC 与 LaunchDaemon 助手通信（双向校验指定要求、授权用户与应用路径）。

## 2. 仓库布局

| 路径 | 内容 |
| --- | --- |
| `home.html` | 产品首页：下载、在线使用、检查更新、部署与发布入口、更新日志 |
| `index.html`、`app.js`、`styles.css` | 旧网页演示（保险箱/填充/验证码等，仅虚构数据，不打入桌面包）与共用样式 |
| `desktop/` | 桌面面板前端（见上） |
| `src-tauri/` | Rust 后端、`tauri.conf.json`（版本指向 `../version.json`）、`tauri.windows.conf.json`、`installer-hooks.nsh`、`Cargo.toml`/`Cargo.lock` |
| `macos/` | `Info.plist` 模板（`LSUIElement` 隐藏程序坞图标，版本占位符由构建脚本替换）、`scripts/build-macos.sh`、温控助手源码 |
| `scripts/` | `check.mjs` 自检、`build.mjs` 构建、`build-windows.mjs`、`verify-windows.ps1` 及各类测试/采样脚本 |
| `assets/` | 品牌图标（SVG、多尺寸 PNG、`icon.icns`）与打赏收款码 |
| `version.json` | 版本唯一数据源：版本号、发布日期、更新说明、产物文件名 |
| `docs/` | 用户指南、开发者指南、发布前验证、Windows 验收、仓库元数据建议 |
| `.github/workflows/` | `ci.yml`、`pages.yml`、`release.yml`、`windows.yml` |
| `design-spec.html`、`fill-recipe.schema.json`、`fill-recipes.example.json` | 设计规格与填充配方格式/示例 |

`dist/`（静态站点）、`build/`（桌面资源）、`release/` 与 Rust 编译目录不纳入版本控制。

## 3. 本地构建

两平台都需要 Node.js 20 及以上与稳定版 Rust。可设置 `CLIPNEST_OUT` 指向独立候选目录；版本取自 `version.json`。候选构建不代表已发布；验证安装包前先在隔离目录或临时系统账户操作，保留已有安装与原数据。

### macOS

需要 Xcode 命令行工具，面向 macOS 13 及以上，生成通用二进制（arm64 + x86_64）的 DMG 与 ZIP。发布构建使用固定 ClipNest 签名证书（自签名，未做 Apple 开发者签名与公证），使系统授权跨版本有效；未提供 `CLIPNEST_SIGN_IDENTITY` 时回退 ad-hoc 签名（见第 6 节）。

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
CLIPNEST_OUT="$PWD/release/toolbox" bash macos/scripts/build-macos.sh
```

温控逻辑的隔离测试（虚构设备与内存寄存器，不链接 IOKit、不注册助手）：

```sh
test_dir="$(mktemp -d)"
clang -fobjc-arc -DCN_HELPER -Imacos/Sources -framework Foundation scripts/thermal-test.m macos/Sources/FanPolicy.m -o "$test_dir/policy"
clang -fobjc-arc -DCN_HELPER -Imacos/Sources -framework Foundation -framework Security scripts/thermal-smc-test.m -o "$test_dir/smc"
"$test_dir/policy" && "$test_dir/smc"
```

### Windows

在 Windows x64 上使用 Rust MSVC 工具链、Visual Studio C++ 构建工具与 Windows SDK。NSIS 默认安装到当前用户目录；面板使用 WebView2，缺失运行时安装程序需联网获取微软引导程序。ZIP 通过系统 PowerShell 调用 .NET ZIP 接口，其他归档使用系统 `tar.exe`；登录项写入当前用户 Run 键，卸载仅删除与本次安装路径匹配的启动值。

```powershell
rustup target add x86_64-pc-windows-msvc
cargo install tauri-cli --version 2.13.1 --locked
$env:CLIPNEST_OUT = "release/toolbox"
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS = "-C target-feature=+crt-static"
node scripts/build-windows.mjs
```

在 macOS 交叉构建可用 `x86_64-pc-windows-gnullvm` + LLVM-MinGW + NSIS：按工具链路径配置 Cargo 目标链接器、CC、AR、WINDRES 与 NSISDIR，设置 `CLIPNEST_WINDOWS_TARGET=x86_64-pc-windows-gnullvm` 后运行同一脚本；该目标动态依赖 `WebView2Loader.dll`，脚本会一并打包。交叉构建无法确认实际安装效果、托盘或输入交互。

## 4. 测试与验证

```bash
node scripts/check.mjs
node scripts/build.mjs
node --test scripts/clipboard.test.mjs scripts/desktop.test.mjs scripts/shot.test.mjs
node scripts/desktop-ui.mjs
node scripts/shot-ui.mjs
cargo test --release --locked --manifest-path src-tauri/Cargo.toml
```

- `check.mjs`：JSON 可解析、版本与产物名一致、页面引用与关键资源存在（不校验 README 内容）。
- `build.mjs`：分别生成 `dist/` 静态站点与 `build/desktop/` 桌面资源。
- 界面测试需要 Chrome 或 Edge（可用 `CHROMIUM` 指定路径），在临时副本中模拟双平台键位与本机命令，不操作真实剪贴板；macOS 原生测试使用独立命名剪贴板与临时文件。
- 采样/发行门槛：`node --test scripts/soak-report.test.mjs scripts/release.test.mjs`（macOS/Linux，发行测试需 Bash 与 sha256sum，不执行上传或发布）；一小时隔离采样与 Windows 资源采样命令见 [发布前验证](pre-release-checks.md) 与 [Windows 实机验收](windows-gui-acceptance.md)。
- 实机验收使用独立测试账户与虚构内容，分别记录主进程、面板与网页子进程的 CPU 时间、RSS/工作集等指标；手动验证全局键位冲突、登录项、安装与卸载。锁屏时可编译可见窗口验收程序，不能据此判定界面已验收。

## 5. CI 与发布流程

- `ci.yml`：日常 CI 校验网页与工具入口，并在 macOS、Windows 分别执行原生测试、编译与安装包校验；Windows 通过临时托管机空目录静默安装、核对卸载登记与程序字节标记、再卸载，测试过程不启动剪贴板监听。桌面交互另行验收。
- `pages.yml`：推送到 `main` 后构建 `dist/` 并发布到 GitHub Pages。
- `release.yml`：汇总网页、macOS、Windows 产物与校验和，按已有标签发行。
- 发布顺序：验收通过并取得发行授权后，使用现有 remote、正常分支与未占用的新版本标签；同步更新版本信息（见第 6 节清单）；推送与版本一致的 `vX.Y.Z` 标签触发 `release.yml`，手动重跑也要选择对应已有标签；网页与两端安装包都成功后才汇总 `SHA256SUMS.txt` 与 GitHub Release。勿用此前版本标签发布本轮候选。只验证不发布的路径与边界见 [发布前验证](pre-release-checks.md)。

下载/更新入口行为：首页与 README 直链 `releases/latest/download/ClipNest-macos.dmg` 等稳定文件名，永远指向最新版（发布流水线在带版本号原件之外另传无版本号别名）；网页检查更新读 `version.json` 比较版本；桌面检查更新读 GitHub Release 的 `latest.json`，确认后下载、验签、安装并自动重启。发布链接解析顺序：`config.js` 的 `repo` → `*.github.io` 域名与路径推导 → 未配置提示。

## 6. 版本升级清单与签名说明

`version.json` 是版本唯一数据源（`tauri.conf.json` 的 `version` 指向 `../version.json`），但以下位置需同步，`check.mjs` 会校验其中大部分：

- [ ] `version.json`：`version`、`releasedAt`、`notes`、`assets`（`dmg`/`macos`/`windows`/`web`/`icon` 文件名含新版本号）
- [ ] `config.js`：`version` 与 `version.json` 一致（`repo`/`pagesUrl` 按需）
- [ ] `src-tauri/Cargo.toml` 与 `Cargo.lock` 中 `clipnest` 包版本
- [ ] `index.html`、`home.html` 中的 `v<版本>` 字样与对应资源文件名
- [ ] 运行 `node scripts/check.mjs` 与第 4 节测试；双平台候选构建与实机验收
- [ ] 推送未占用的 `vX.Y.Z` 标签触发发布（需发行授权）

### 应用内更新签名（Tauri updater）

- 首次启用时用 Tauri CLI 2.13.1 的 `cargo tauri signer generate -w <私钥文件路径>` 生成并备份发布密钥，私钥放在仓库之外。
- `.pub` 内容设为 Actions 变量 `CLIPNEST_UPDATER_PUBLIC_KEY`；私钥内容与密码分别设为 Actions 密钥 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
- 发布流程把公钥编入两端安装包，签署 macOS 通用 `.app.tar.gz` 与 Windows x64 NSIS 安装包并生成 `latest.json`；后续发行持续使用同一密钥。应用内更新签名与 macOS/Windows 系统代码签名分别配置。
- 旧版需先手动安装一次支持应用内更新的版本，之后可在应用内升级。

### macOS 签名证书与系统授权（TCC）

辅助功能、录屏等授权按代码签名记录；ad-hoc 签名的指定要求是 `cdhash`，每次构建都变，更新后开关显示开启但实际不生效。发布流程因此使用固定证书：

- 生成代码签名用途的自签名证书（如 `CN=ClipNest Local Signing`，10 年有效），导出 `.p12` 并备份到仓库之外。
- `.p12` 的 base64 设为 Actions 密钥 `MACOS_SIGN_CERT_P12`，导出密码设为 `MACOS_SIGN_CERT_PASSWORD`，可选把证书名设为 Actions 变量 `MACOS_SIGN_IDENTITY`；未配置时 `release.yml` 回退 ad-hoc。
- `build-macos.sh` 用该身份签名主程序与温控助手，指定要求变为 `identifier "app.clipnest.mac" and certificate root = H"..."`，跨版本不变；本地构建可把 `.p12` 导入专用钥匙串并设置 `CLIPNEST_SIGN_IDENTITY="ClipNest Local Signing"`，同时让 `codesign` 能访问该钥匙串。
- 从 ad-hoc 版升级到固定证书版后，辅助功能、录屏与温控助手需最后重新授权一次，之后更新沿用；更换证书同样需要用户重新授权一次。移动应用或改用 ad-hoc 构建后温控助手需重新授权。应用更新后不再比较二进制哈希：`macos/scripts/helper-revision.sh` 对温控助手源文件取哈希得到源码修订号，构建时经 `-DCN_HELPER_REVISION` 同时编入助手与主程序（见 `build-macos.sh`、`src-tauri/build.rs`）；已安装助手在每个 XPC 响应中回报 `revision`，客户端据此判断，不一致或旧助手没有该字段时把状态报为 `update` 并提示重新授权同步，助手源码未变时的重新编译不会触发重新授权。
- 温控策略持久化在 `src-tauri/src/thermal.rs`：`Apply` 经助手确认成功后写入数据目录 `fan-plan.json`（原子写），`Auto`/`Uninstall` 清除，失败不覆盖；`Register` 授权成功且尚无生效策略时自动恢复一次，`Read` 在首次读取时按会话尝试一次，`fan-restore.json` 记录本次常驻会话（面板进程取父进程 PID），确保同一会话内助手交还系统后不会反复接管；常驻端启动时在 `tray.rs` 后台调用 `restore_on_launch`，此时允许常驻端自身作为 XPC 所有者（`ThermalService.m` 的 `ownerOf:`）。休眠/唤醒仍由助手交还系统且不自动恢复。
