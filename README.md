# ClipNest · 本地桌面工具箱

ClipNest 为 macOS 和 Windows 提供剪贴板历史、本机密码本、截图与标注、压缩与解压、系统监控。常驻端负责菜单栏或托盘、全局快捷键和剪贴板监听。需要界面时才启动 Tauri 2 面板：点击菜单栏图标或按全局快捷键会弹出悬浮窗，内含剪贴板、密码本、本机硬件信息与风扇调节；点击「主界面」或右键菜单才打开完整工具箱。全局快捷键或托盘「截图」可框选屏幕、标注并固定到桌面。运行无需登录和自建服务器。只有手动检查更新或打开外部链接会访问网络。

**桌面安装包独立于旧网页原型。** 账号保险箱、自动填充、验证码演示及模拟凭据不会打入桌面包，旧网页中的演示仅供体验，请勿输入真实凭据。桌面版的剪贴板历史未加密，请留意复制内容。

## 文件

| 文件 | 内容 |
| --- | --- |
| `home.html` | 产品首页：下载 macOS 安装包、在线使用、检查更新、部署与发布入口、更新日志 |
| `desktop/` | 桌面入口、工具注册表、设置页（居中头部 + 通用 / 剪贴板 + 作者 / 仓库 / 支持 / 反馈四张卡片）、系统监控、密码本（`notes.js`：备忘录式列表与编辑区、点击回填）、截图选区与就地标注 / 桌面贴图（`capture.*`、`pin.*`、`shot.css`、`shot-geom.mjs` 几何与图形变换计算），以及悬浮窗（`popup.js`：顶栏按钮、本机硬件与风扇调节） |
| `ui.js`、`clipboard.js` | 对话框和剪贴板控件，由网页和桌面共用 |
| `index.html` | 网页原型：剪贴板页、保险箱三栏、填充 HUD、验证码 HUD、常用工具、设置（居中头部 + 设置卡片 + 作者 / 仓库 / 支持 / 反馈四张卡片） |
| `styles.css` | 界面样式（Apple HIG 风格，浅色 / 深色） |
| `app.js` | 应用数据、交互逻辑、本地保存与更新检查 |
| `tools.js` | 常用工具前端逻辑：压缩包列表 / 解压 / 压缩、哈希、Base64、JSON、时间戳、随机密码，以及原生通道调用 |
| `config.js` | 发布配置：`name` / `version` / `repo` / `pagesUrl`（当前 `repo: 'chao-a-chao/clipnest'`） |
| `release.js` | 无依赖的发布辅助：解析 GitHub 链接、比较版本、读取 `version.json` 检查更新；在安装包内走原生通道 |
| `version.json` | 版本唯一数据源：版本号、发布日期、更新说明、发布产物文件名（`dmg` / `macos` / `windows` / `web` / `icon`） |
| `manifest.webmanifest` | PWA 清单（名称、主题色、图标） |
| `design-spec.html` | 设计规格：线框图、本地存储结构、填充配方格式、交互约定 |
| `fill-recipe.schema.json` | 填充配方 JSON Schema（Draft 2020-12） |
| `fill-recipes.example.json` | 企业微信、两步登录 OA 两份示例配方 |
| `assets/` | 品牌图标：`icon.svg`、`icon-maskable.svg`、多尺寸 PNG（32–1024）、`apple-touch-icon.png`、`icon.icns`；打赏收款码 `donate-wechat.jpg`（已裁剪到二维码白卡区域） |
| `src-tauri/src/main.rs`、`resident.rs` | 区分常驻和面板进程、管理采集与写库线程、传递状态通知 |
| `src-tauri/src/tray.rs`、`macos.rs` | macOS 菜单栏、监听事件、窗口位置和登录项 |
| `src-tauri/src/windows_tray.rs`、`windows.rs`、`windows_files.rs` | Windows 系统托盘、登录项、剪贴板通知、归档和文件定位 |
| `src-tauri/src/shortcut.rs`、`monitor.rs` | 快捷键注册、持久化及按需单次采样 |
| `src-tauri/src/panel.rs` | Tauri 窗口、命令注册、更新检查与面板进程回收 |
| `src-tauri/src/notes.rs` | 本机密码本：`notes.json` 读写与回填顺序（账号 → 切换密码框 → 密码） |
| `src-tauri/src/shot.rs` | 截图流程：临时截图文件、选区 / 编辑 / 固定窗口登记与销毁、PNG 解码、复制与另存为 |
| `src-tauri/src/pasteboard.rs` | macOS 剪贴板格式、隐私标记、原始内容写回 |
| `src-tauri/src/clipboard.rs` | 面板查询、固定、清理、复制和本机导出 |
| `src-tauri/src/history.rs` | SQLite 读写、搜索、缩略图和 100 条上限 |
| `src-tauri/src/tools.rs`、`macos_files.rs` | 文件选择、归档接口、分块哈希、macOS 压缩解压和访达定位 |
| `src-tauri/tauri.conf.json`、`Cargo.toml`、`Cargo.lock` | 桌面构建、权限和依赖版本 |
| `macos/Info.plist` | 应用信息模板（`LSUIElement` 隐藏程序坞图标；`__VERSION__` / `__BUILD__` 由构建脚本替换） |
| `macos/scripts/build-macos.sh` | 构建 `ClipNest.app`（arm64 + x86_64 通用二进制）、固定证书签名（未配置证书时回退 ad-hoc）、打包 `.zip` 与 `.dmg` |
| `src-tauri/tauri.windows.conf.json`、`installer-hooks.nsh` | Windows 安装范围、语言和卸载时的登录项清理 |
| `scripts/build-windows.mjs`、`scripts/verify-windows.ps1` | 生成 NSIS 安装程序，在临时托管机验证安装及卸载 |
| `scripts/check.mjs` | 项目自检：JSON 可解析、版本与产物名一致、页面引用与关键资源存在 |
| `scripts/build.mjs` | 分别生成 `dist/` 静态站点和 `build/desktop/` 桌面资源 |
| `.github/workflows/ci.yml` | 网页校验、macOS 打包及复用 `windows.yml` 进行 Windows 验证 |
| `.github/workflows/pages.yml` | 部署：推送到 `main` 后构建并发布到 GitHub Pages |
| `.github/workflows/release.yml` | 汇总网页、macOS、Windows 产物和校验和，按已有标签发行 |

## 桌面操作

- 首次手动打开（从启动台、应用程序或访达打开）显示工具箱主界面。点击屏幕顶部的菜单栏剪贴板图标（Windows 为托盘图标）会弹出悬浮窗，再次点击收起；右键菜单可打开或隐藏主界面、切换登录时自动启动或退出。
- 悬浮窗顶栏提供「主界面」「固定」「关闭」：点「主界面」收起悬浮窗并打开完整工具箱；点「固定」后悬浮窗失去焦点不会自动收起，未固定时点击其他应用立即自动收起。
- 在输入框中按 `Option+V`（macOS）或 `Ctrl+Alt+Space`（Windows）会打开同一个悬浮窗，优先定位到输入位置附近，无法定位时显示在鼠标附近。用方向键选择，按回车或单击卡片粘贴，按 Esc 收起。macOS 首次使用请到「设置 → 自动粘贴 → 去授权」开启辅助功能权限。在「设置」中点击快捷键进行录入，按 Esc 取消。新组合被占用时保留此前注册；首次注册失败可从托盘或菜单栏进入主界面设置。
- 密码本像备忘录一样保存测试账号（标题、账号、密码、备注、回填方式）。在网页或微信开发者工具聚焦输入框后，用快捷键呼出悬浮窗并切到「密码本」，点击条目即可回填：macOS 通过辅助功能判断当前是密码框还是账号框，密码框只填密码，账号框先填账号再定位密码框填密码；读不到时按「账号 → Tab → 密码」回退，Windows 使用固定顺序。每条记录可选择回填方式与「回填后按回车」。回填写入剪贴板时带隐私标记，不进入剪贴板历史，完成后若剪贴板仍是该密码会清空。主界面的「密码本」页支持搜索、新建、自动保存、显示/隐藏、随机生成、复制与删除；「回填到当前窗口」会返回上次唤起悬浮窗时的窗口，没有目标窗口时复制密码供手动粘贴。
- 截图（Snipaste 式就地标注）：按 `⇧⌘A`（macOS）或 `Ctrl+Alt+A`（Windows）、右键托盘或菜单栏图标选「截图」、或点击主界面侧栏「截图」，屏幕冻结后直接在画面上框选与标注，不再另开编辑窗口。截图快捷键可在「设置 → 通用 → 截图」中点击「录入快捷键」自行设置（与全局唤起剪贴板互不覆盖，被占用或重复时保留原组合并提示原因）；首次启动默认组合被占用时会自动尝试备选组合，设置页显示当前实际生效的组合。拖动框选时放大镜实时显示像素坐标、颜色值与选区尺寸；松开后选区带 8 个手柄可拖动调整，按住空格拖动或方向键（`Shift` 为 10px）移动选区，右键取消选区，`Esc` 取消截图。
- 标注工具栏吸附在选区下方（空间不足时自动翻到上方）：选择（`V`）、矩形（`R`）、椭圆（`O`）、线条（`L`）、箭头（`A`）、铅笔（`P`）、马克笔（`H`）、文字（`T`）、马赛克（`M`）、高斯模糊（`B`）、橡皮擦（`E`），颜色面板（8 色 + 自定义取色）与细 / 中 / 粗三档粗细。马赛克与高斯模糊为笔刷描边（按笔迹裁剪整屏马赛克 / 降采样模糊结果，不依赖 `ctx.filter`）；文字点击位置直接输入（`Shift+Enter` 换行、`Enter` 或失焦提交）；橡皮擦只擦除已绘制的标注；选择工具可点选、拖动、四角缩放标注，`Delete` 删除；撤销 / 重做（`⌘Z` / `⇧⌘Z`）覆盖每一步绘制、擦除与移动。
- 完成截图：`Enter` / 双击选区 / 工具栏对勾复制并关闭（`⌘C` 同效），`⌘S` 保存 PNG（默认文件名 `截图-YYYYMMDD-HHMMSS.png`），`F3` 或工具栏图钉贴图到桌面；导出的 PNG 只包含选区范围。确认后的截图会写入系统剪贴板，同时记入 ClipNest 剪贴板历史（带缩略图），可在剪贴板列表中再次复制。
- 贴图（固定到桌面）：固定窗口为带投影的无边框、透明背景、始终置顶窗口，按住鼠标左键拖动移动；滚轮缩放（向上放大、向下缩小，以指针位置为锚点并保持宽高比，最小 40px、最大 4096px），缩放时顶部显示百分比；`Ctrl` / `⌘` + 滚轮调整不透明度；鼠标悬停显示工具条（旋转 90°、水平 / 垂直翻转、不透明度滑块、鼠标穿透、始终置顶、实际大小、复制、保存、关闭、收起）；点最右侧箭头可收起工具条，收起后不再随悬停出现，右键点击图片重新显示，再次右键打开原生菜单（复制图片、另存为 PNG、旋转 90°、水平翻转、垂直翻转、不透明度、始终置顶、鼠标穿透、重置缩放、收起工具条、关闭）；快捷键 `R` 旋转、`H` / `V` 翻转、`[` / `]` 不透明度、`⌘C` 复制、`⌘S` 保存、`⌘0` 实际大小、双击或 `Esc` 关闭，可同时固定多张；关闭全部截图窗口后恢复原来的主界面或悬浮窗。
- 开启「鼠标穿透」后点击会落到下层窗口，可从托盘或菜单栏右键菜单「恢复鼠标穿透的截图」关闭穿透；「始终置顶」取消后窗口回到普通层级。透明窗口在 macOS 上依赖 `macOSPrivateApi` 私有 API。
- macOS 首次使用截图需在「系统设置 → 隐私与安全性 → 录屏与系统录音」中授权 ClipNest，设置页「截图」行显示授权状态与「去授权」入口。
- 悬浮窗下半部分显示本机硬件信息：设备名与系统、CPU、内存、磁盘、网络速率；macOS 额外显示 CPU / GPU / SoC / 电池温度与风扇转速，并可在「系统自动 / 手动 / 智能曲线」之间切换、应用策略或「交还系统」。双风扇在悬浮窗内联动，独立调节与温控助手授权/移除仍在主界面的「硬件温控」中完成。Windows 仅显示硬件信息。悬浮窗隐藏或收起后停止采样。
- 输入工具名或用途，按上下方向键选择并回车。面板内用 `⌘K` 或 `Ctrl+K` 返回入口，用主修饰键加 1、2、3 切换工具，加逗号打开设置。剪贴板内可用 `⌘F` 或 `Ctrl+F` 搜索。
- 剪贴板页支持搜索、分类、固定、再次复制、删除和清理。文本工具和哈希校验保留在「压缩与解压」中。文件任务在工作线程中运行。关闭窗口会收起面板，有正在写入的文件时等任务结束再退出面板。未保存的面板输入可能重置。
- 系统监控显示 CPU、内存、网络上下行速率和启动卷空间。CPU 和网速需要两次采样建立差分，网速按网卡收发字节增量和实际间隔计算，虚拟网卡可能重复计入流量。页面可见时每次采样结束后等 2 秒再请求。柱图最多保留近 1 分钟的 30 个样本，CPU 趋势最多保留近 5 分钟的 150 个样本。切出、隐藏或关闭即停止续订、清空曲线并丢弃在途结果，不写入磁盘。
- macOS 工具箱主页的「硬件温控」可查看 CPU、GPU、电池和 SoC 各组可用探头的最高温度及风扇转速。不同机型的 SMC 键和可写能力不同，无探头时显示不可用。无风扇、外部已接管、数据不完整或超过两个风扇时仅监测。Windows 不启用该模块。
- 手动和智能曲线支持联动或独立设置。百分比对应各风扇硬件转速范围。智能曲线按 CPU、GPU、SoC 最高温度在 45、60、75、90 °C 节点间插值。高温时提高下限，检测到热压力严重、温度过高、探头丢失、风扇停转或写入失败时尝试恢复系统自动。面板关闭后仅已接管的策略继续，助手观察常驻进程退出和系统休眠，恢复后不自动重新接管。若固件拒写或助手异常终止，不能保证恢复成功。
- 登录时自动启动由设置或托盘菜单控制，登录启动只打开常驻端。退出 ClipNest 后停止监听。旧网页仍可通过 `home.html` 或 `index.html` 打开。

## 设置页

桌面版与网页版的设置页采用同一布局：顶部居中显示应用图标、名称、版本胶囊、「检查更新」与「更新记录」入口，下方是更新状态；中间是设置卡片；底部是 2×2 入口卡片。

| 卡片 | 行为 |
| --- | --- |
| 主作者 | 跳转 `https://github.com/<owner>`，副标题显示 owner 名 |
| 开源仓库 | 跳转 `https://github.com/<owner>/<repo>`，副标题显示仓库名 |
| 赞助支持 | 打开微信打赏弹窗（与首页 `#donate` 同一收款码） |
| 意见反馈 | 跳转 `https://github.com/<owner>/<repo>/issues/new` |

- 四张卡片的链接在页面加载时由 `release.js` 的 `urls()` 按 `config.js` 的 `repo` 解析，更换仓库后无需改 HTML；静态 `href` 保留当前仓库作为兜底。
- 桌面版「更新记录」指向 GitHub Releases，网页版指向 `home.html#changelog`；桌面版保留「通用（快捷键 / 自动粘贴 / 登录项 / 外观）」与「剪贴板」卡片，网页版保留原有六张设置卡片与「关于与更新」卡片。
- 更新状态 `#updateStatus` 带 `data-state`（`idle` / `busy` / `ok` / `new` / `offline` / `error`），状态圆点随之变色。

## 本地打包

两平台都需要 Node.js 20 及以上和稳定版 Rust。可设置 `CLIPNEST_OUT` 指向独立候选目录。版本取自 `version.json`。候选构建不代表已经发布。安装包验证前先在隔离目录或临时系统账户中操作，保留已有安装和原数据。

### macOS

使用 Xcode 命令行工具，面向 macOS 13 及以上。命令生成通用二进制的 DMG 和 ZIP。发布构建使用固定的 ClipNest 签名证书（自签名证书，未做 Apple 开发者签名与公证），使 macOS 的系统授权在版本更新后仍然有效；未提供 `CLIPNEST_SIGN_IDENTITY` 时回退为 ad-hoc 签名。主程序为菜单栏应用，使用 `SMAppService` 管理登录项。

可在「硬件温控」中点击「授权温控助手」，由 macOS 验证管理员身份后安装并注册本机 LaunchDaemon。授权完成后需另行应用风扇策略。XPC 双向校验应用的指定要求（固定证书签名时为证书与标识要求，跨版本一致；ad-hoc 签名时为两个架构的代码哈希），助手还校验授权用户与应用路径。使用固定证书签名后更新版本无需重新授权温控助手；移动应用或改用 ad-hoc 构建后需要重新授权。温控页的「移除助手」会先交还系统控制再卸载。签名和授权通过后，调速仍取决于机型固件是否接受模式与目标转速写入。

以下隔离测试使用虚构设备和内存寄存器，不链接 IOKit，不注册助手。

```sh
test_dir="$(mktemp -d)"
clang -fobjc-arc -DCN_HELPER -Imacos/Sources -framework Foundation scripts/thermal-test.m macos/Sources/FanPolicy.m -o "$test_dir/policy"
clang -fobjc-arc -DCN_HELPER -Imacos/Sources -framework Foundation -framework Security scripts/thermal-smc-test.m -o "$test_dir/smc"
"$test_dir/policy" && "$test_dir/smc"
```

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
CLIPNEST_OUT="$PWD/release/toolbox" bash macos/scripts/build-macos.sh
```

### Windows

在 Windows x64 上使用 Rust MSVC 工具链、Visual Studio C++ 构建工具和 Windows SDK。NSIS 默认安装到当前用户目录。面板使用 WebView2，缺少运行时时安装程序需要联网获取微软引导程序。ZIP 通过系统自带的 Windows PowerShell 调用 .NET ZIP 接口，其他归档使用系统目录的 `tar.exe`，可用格式取决于系统版本。登录项写入当前用户的 Run 键，卸载仅删除与本次安装路径匹配的启动值。

```powershell
rustup target add x86_64-pc-windows-msvc
cargo install tauri-cli --version 2.13.1 --locked
$env:CLIPNEST_OUT = "release/toolbox"
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS = "-C target-feature=+crt-static"
node scripts/build-windows.mjs
```

在 macOS 交叉构建时可用 `x86_64-pc-windows-gnullvm`、LLVM-MinGW 和 NSIS。按工具链路径配置 Cargo 的目标链接器、CC、AR、WINDRES 和 NSISDIR，设置 `CLIPNEST_WINDOWS_TARGET=x86_64-pc-windows-gnullvm` 后运行同一个脚本。该目标动态依赖 `WebView2Loader.dll`，脚本会把它一并打包。交叉构建无法确认实际安装效果、托盘或输入交互。

## 下载 / 部署 / 更新按钮

| 入口 | 位置 | 行为 |
| --- | --- | --- |
| 下载 macOS 安装包 | `home.html` hero 与「下载、部署与更新」 | 直链 `releases/download/v<版本>/ClipNest-<版本>.dmg`；未配置 `repo` 时提示先填写 `config.js` |
| 离线网页包 | `home.html`「下载、部署与更新」 | 直链 `releases/download/v<版本>/ClipNest-web-<版本>.zip` |
| 在线使用 | `home.html` 导航与 hero | 打开 `index.html` |
| 网页检查更新 | `home.html`、网页设置「关于与更新」 | 读取 `version.json` 并比较版本，发现新版本后可打开 `releases/latest` |
| 桌面检查更新 | 桌面设置「关于」 | 读取 GitHub Release 的 `latest.json`。发现新版本后，确认即可下载对应平台的更新，验证签名并安装，安装完成后自动重启 |
| 部署与发布 | `home.html#deploy`、应用设置链接 | 展示 Releases / Actions / GitHub Pages 链接与部署说明 |

发布链接解析顺序：`config.js` 的 `repo` → 若站点托管在 `*.github.io` 则自动从域名与路径推导 `owner/repo` → 都取不到时保持未配置状态并给出提示。

## GitHub 构建流水线

日常 CI 校验网页和工具入口，并分别在 macOS 和 Windows 执行原生测试、编译与安装包校验。Windows 通过临时托管机的空目录静默安装、检查卸载登记并逐字节核对程序与预期 NSIS 类型标记，再卸载。测试过程不启动剪贴板监听。桌面交互需要另行验收。原有 Pages 工作流仍仅使用 `dist/`。

验收通过并取得发行授权后，使用现有 remote、正常分支和未占用的新版本标签。同步更新 `version.json`、`config.js`、Cargo 清单和锁文件、页面版本和对应资源文件名。推送与此版本一致的 `vX.Y.Z` 标签触发 `release.yml`。手动重跑也要选择对应的已有标签。网页和两端安装包都成功后才汇总 `SHA256SUMS.txt` 和 GitHub Release。请勿用此前的版本标签发布本轮候选。

### 应用内更新签名

- 首次启用时，用 Tauri CLI 2.13.1 的 `cargo tauri signer generate -w <私钥文件路径>` 生成并备份发布密钥。将 `.pub` 文件内容设为仓库 Actions 变量 `CLIPNEST_UPDATER_PUBLIC_KEY`，将私钥文件内容和密码分别设为 Actions 密钥 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。请把私钥文件放在仓库之外。
- 发布流程把公钥编入两个桌面安装包，签署 macOS 通用 `.app.tar.gz` 和 Windows x64 NSIS 安装包，并生成 `latest.json`。请在后续发行中持续使用同一密钥。应用内更新签名与 macOS、Windows 的系统代码签名分别配置。
- 已安装的旧版需要先从发布页手动安装一次支持应用内更新的版本。后续可在应用内升级。从 ad-hoc 签名版本升级到固定证书签名版本后，辅助功能、录屏权限与温控助手需要最后重新授权一次，之后版本更新会沿用。

### macOS 签名证书与系统授权

macOS 的辅助功能、录屏等授权（TCC）按应用的代码签名记录。ad-hoc 签名的指定要求是 `cdhash`，每次构建都会变化，系统会把更新后的应用当成另一个应用：系统设置里的开关仍显示开启，但实际授权不会生效，需要重新开启。发布流程因此使用固定的签名证书：

- 生成一张代码签名用途的自签名证书（如 `CN=ClipNest Local Signing`，10 年有效），导出为 `.p12` 并备份到仓库之外。
- 将 `.p12` 的 base64 内容设为 Actions 密钥 `MACOS_SIGN_CERT_P12`，导出密码设为 `MACOS_SIGN_CERT_PASSWORD`，可选地把证书名称设为 Actions 变量 `MACOS_SIGN_IDENTITY`。未配置时 `release.yml` 回退为 ad-hoc 签名。
- `build-macos.sh` 用该身份签名主程序与温控助手，指定要求变为 `identifier "app.clipnest.mac" and certificate root = H"..."`，跨版本保持不变。
- 本地构建可使用同一证书：把 `.p12` 导入专用钥匙串并设置 `CLIPNEST_SIGN_IDENTITY="ClipNest Local Signing"`，同时让 `codesign` 能访问该钥匙串。

更换证书会使指定要求变化，已安装用户需要重新授权一次。

`dist/`、`build/`、`release/` 和 Rust 编译目录均不纳入版本控制。

## 网页原型演示（仅限虚构数据）

自动填充失败或目标不支持写入（如微信小程序、跨域 iframe、未识别控件）时，提供三处固定复制入口，保证仍能手动完成登录：

- **保险箱详情**：主按钮旁固定「复制密码」「复制用户名」，TOTP 卡片带独立复制；下方有复制粘贴提示条；账号、密码（显示后）、动态码文本均可直接选中复制（`user-select: text`）。
- **填充 HUD**：底部固定「手动复制」；目标窗口字段下方固定「自动填充没生效？手动复制账号密码」。手动复制面板逐项列出账号 / 密码 / 动态码，各有「复制」按钮（点击后变为「已复制」）、密码显示切换，以及三步粘贴说明。
- **填充失败场景**：Dock 的「填充失败」模拟无法自动填充的登录页——目标窗口与 HUD 显示“无法自动填充”，HUD 自动展开手动复制面板；此时在列表选账号只会打开复制面板，不会假装填入成功。
- **验证码 HUD**：识别结果可先修改，再点「复制验证码」粘贴到登录页。
- 每次复制都用 Toast 说明下一步（“已复制，去登录页按 ⌘V 粘贴”），密码复制会写入隐藏标记，避免出现在本机历史。

## 打赏支持

- **产品首页**：导航「打赏支持」与页脚链接跳到 `#donate` 区块——左侧说明（完全免费、无付费版、不收集信息），右侧微信收款码卡片（`assets/donate-wechat.jpg`），移动端自动改为单列。
- **应用内**：设置页底部「赞助支持」卡片（`#donateBtn`）点击打开打赏弹窗（二维码 + 微信扫码支付 + 自愿说明）；支持 Esc、点击遮罩、关闭按钮三种方式关闭，关闭后焦点回到按钮。
- 收款码为静态图片，不发起任何网络请求、不接入支付 SDK；打赏完全自愿，不影响任何功能。

## 常用工具

文件类工具仅桌面版可用。文本工具可以离线使用。下表列出通用行为和 macOS 实现。

| 工具 | 能力 | 实现 |
| --- | --- | --- |
| 解压压缩包 | 选择压缩包后先列出前 500 个条目与总数，可改解压目录（默认在同目录新建去后缀文件夹，重名自动加序号），一键解压并显示文件数 | Rust 调用系统 `/usr/bin/tar`（bsdtar + libarchive，支持 zip、7z、rar4/rar5、tar、gz、bz2、xz 等） |
| 压缩为 ZIP | 选择文件夹后在同目录生成 `<文件夹名>.zip`，完成后可在访达中显示 | Rust 调用 `/usr/bin/ditto -c -k --keepParent --norsrc --noextattr --noacl`，避免 `._*` 资源分叉条目 |
| 文件哈希校验 | 选择任意文件，计算并展示 MD5 / SHA-1 / SHA-256 / SHA-512，逐项可复制 | Rust 每次读取 1 MB，同时计算四项摘要 |
| 文本工具 | Base64 编解码（UTF-8，支持中文）、JSON 格式化 / 压缩与错误定位、Unix 时间戳 ↔ 本地 / UTC 时间、随机密码（可选长度与字符类别，`crypto.getRandomValues` + 拒绝采样，保证每类至少一个） | 纯前端 `tools.js`，不联网 |

页面通过 `window.ClipNestNative.call` 调用 Tauri 命令。文件工具继续使用 macOS 的 `tar`、`ditto` 和访达。解压预览只保留前 500 个条目，后续只计数。

## 常驻内存与平台扩展

- 同一个可执行文件有两种运行方式。通常启动时先建立原生菜单栏和采集线程。登录启动或传入 `--background` 时只保留常驻进程。手动启动会自动展开面板。
- 常驻端最多启动一个 `--panel` 子进程。父进程通过匿名管道发送显示、收起、设置及历史变化信号。两个进程各自打开同一 SQLite 数据库，管道不传输剪贴板内容，不监听网络端口。常驻端退出时，管道关闭，面板随之收起。
- 采集与写库之间只排队一条待写入记录。每个数据库连接的页缓存目标为 512 KiB。保存图片时只读尺寸，原始字节直接写入 SQLite BLOB。大图、长文本和文件任务仍会短时增加内存，100 条上限并非总字节数上限。
- 面板只创建一个 WebView。页面合并连续刷新，复用未变化的卡片。图片靠近可见区域才串行生成缩略图，缓存最多 12 张。解码内存预算为 96 MiB，超大图片可能无法预览，仍可回写原图。WebKit 的 GPU、网络和内容进程由系统管理，打开面板时没有固定的进程内存上限。
- 在 macOS 上分开记录主进程的 physical footprint、RSS 以及面板和 WebKit 子进程。比较冷启动、连续复制超过 100 条、反复收起再打开、任务完成后空闲这几个阶段。RSS 包含共享映射，不能直接将多个进程的 RSS 求和作为独占内存。
- Windows 用 `WM_CLIPBOARDUPDATE` 监听变化。托盘复用 Tauri 的消息循环，不预建 WebView。历史与平台隔离，Windows 归档实现使用 `FileTools` 接口。
- 增加工具时先在 `desktop/registry.mjs` 注册名称、关键词、图标和本地脚本，入口和导航共享顺序与快捷键。页面按需载入脚本，监听 `toolbox-change` 管理活动状态。按平台区分的系统操作放在 Rust 适配模块，长耗时任务进入工作线程。
- 每次刷新仅传递新预览和旧记录的编号、固定、搜索标记。初始只渲染 16 张卡片，接近底部时分批追加。切走后停止接收页面查询，回到剪贴板时重新同步。系统掌控 WebKit 和 WebView2 资源，应用未设置进程 RSS 硬上限。

## 本地保存

- macOS 桌面版每隔约 180 毫秒检查一次 `NSPasteboard.changeCount`。短于该间隔的连续复制可能只捕获最后一次。关闭面板后继续监听，退出应用后停止。若系统拒绝访问，请在系统设置中允许 ClipNest 读取剪贴板。
- macOS 使用 `~/Library/Application Support/app.clipnest.mac/clipboard/history.sqlite3`，Windows 使用 `%APPDATA%/app.clipnest.windows/clipboard/history.sqlite3`。写入与淘汰在同一事务中完成。总数最多 100 条，固定项计入上限。优先淘汰最早的未固定项，旧记录全固定时淘汰最早的固定项。
- 文本保留原文。图片只保存原图，预览按需生成。文件只记录路径，原文件移动或删除后无法从历史恢复。来源应用根据采集时的前台窗口推断。
- 历史内容没有应用层加密。应用跳过标有 transient、concealed、自动生成或自身回写的内容。其他应用未加标记的密码等文本仍可能被记录。清空历史不会清空当前系统剪贴板。
- Windows 跳过声明排除或不允许加入历史的格式，以及本应用的回写标记。应用启动前的剪贴板不会自动导入。
- 桌面设置可导出 `clipnest-local-data.json`，内容包括文本原文、文件路径和图片预览。请保护导出的文件。旧网页原型的账号数据不会导入桌面版。主题保留 `clipnest-theme`，全局组合保存在应用数据目录的 `shortcut.json`。
- 密码本保存在 `~/Library/Application Support/app.clipnest.mac/notes/notes.json`（Windows 为 `%APPDATA%/app.clipnest.windows/notes/notes.json`），目录权限 0700、文件 0600，明文保存且不上传网络；界面底部可「打开文件夹」直接查看或备份该文件。
- 截图与固定窗口的临时图片放在系统临时目录的 `clipnest-shot`（目录权限 0700、文件 0600），启动时清空；关闭对应窗口即删除。截图确认后写入系统剪贴板并作为图片条目记入剪贴板历史；保存位置由系统对话框决定。

## 验证

只生成候选的 CI 路径、macOS 正常可见窗口验收和多种负载的常驻采样见工程内的 `docs/pre-release-checks.md`。锁屏时可编译可见窗口验收程序，不能据此判定界面已验收。

```bash
node scripts/check.mjs
node scripts/build.mjs
node --test scripts/clipboard.test.mjs scripts/desktop.test.mjs scripts/shot.test.mjs
node scripts/desktop-ui.mjs
node scripts/shot-ui.mjs
cargo test --release --locked --manifest-path src-tauri/Cargo.toml
```

界面测试需要 Chrome 或 Edge，亦可通过 `CHROMIUM` 指定路径。它在临时副本中模拟双平台键位和本机命令，不操作真实剪贴板。macOS 原生测试使用独立命名剪贴板和临时文件。实机验收请使用独立测试账户和虚构内容，分别记录主进程、面板与网页子进程的 CPU 时间、RSS（Windows 工作集）及系统独立提供的其他内存指标。覆盖后台、前台、反复开关、持续复制、监控切换、压缩中收起和退出。手动验证全局键位冲突、登录项以及安装和卸载。

在已经本地构建过的 macOS 开发机上，用以下命令复现一小时隔离采样。需要 Swift 编译工具和已缓存的 Rust 依赖。脚本使用独立命名剪贴板、临时数据目录和不激活的透明窗口，关闭托盘图标和全局热键，强制剪贴板页面刷新。网页会报告自身的真实隐藏状态。结果不能代表正常托盘或前台绘制的全部开销。若使用 `--quick` 检查探针，报告会明确提示时长不足。

```bash
run_dir="$(mktemp -d)"
python3 scripts/soak-macos.py "$run_dir/raw" &&
  node scripts/soak-report.mjs "$run_dir/raw" "$run_dir/report"
printf '%s\n' "$run_dir"
```

报告中的 RSS、系统物理占用、单核 CPU 按进程分别列出。原始记录保留在 `raw/`，报告位于 `report/report.html`。使用 `node --test scripts/soak-report.test.mjs scripts/release.test.mjs` 在 macOS 或 Linux 验证采样分析和本地发行门槛，发行测试需要 Bash 和 sha256sum，不执行上传或发布。

Windows 实机验收见工程内的 `docs/windows-gui-acceptance.md`。先用 `scripts/windows-acceptance.ps1` 核对候选和生成虚构素材。安装、卸载、真实快捷键冲突及长测需要在隔离的 Windows 测试桌面执行。

在 Windows 独立测试账户中，可在任务管理器确认主进程 ID 后执行以下命令。将 1234 替换为本次常驻端 ID。脚本记录相关进程的工作集、时间和父子关系，仅在本实例 WebView2 子进程首次出现时读取启动参数来判断角色，不保存命令行。示例输出到临时目录，CPU 按单核百分比计算。首次采样没有区间值。

```powershell
./scripts/measure-windows.ps1 -RootId 1234 -Seconds 900 | Export-Csv -NoTypeInformation -Path "$env:TEMP/clipnest-samples.csv"
```

### 旧版验证记录

以下为旧版网页及 Swift 外壳的历史记录，当前版本请执行上面的验证命令。

- 应用已用无头 Chrome 走通：剪贴板筛选 / 搜索 / 固定 / 删除 / 清空 → 保险箱免登录打开 → 管理员确认 → 填充 → 验证码识别 / 低置信度 → 填入，控制台无报错。
- 手动复制回退已验证（41 项断言）：填充失败场景自动展开面板、账号 / 密码 / 动态码复制与提示、密码显示切换、文本可选中、复制面板与验证码复制、正常填充不受影响，控制台无报错。
- 本地保存已验证（36 项断言）：修改后刷新页面，剪贴板、收藏、最近使用、开关与保留时长均恢复；恢复演示数据后回到初始状态。
- 打赏功能已验证（22 项断言）：首页导航 / 页脚入口、打赏区块与二维码加载（835px）、移动端无横向溢出、应用内弹窗打开 / Esc / 遮罩 / 关闭按钮关闭与焦点回归，深浅色截图检查正常。
- 常用工具已验证（79 项断言，含设置页登录项开关）：网页版文本工具（Base64 中文往返、JSON 格式化 / 压缩 / 错误提示、时间戳双向转换、随机密码长度与字符类别）、网页版文件工具提示与按钮禁用、原生通道桩测试压缩包列表 / 解压 / 哈希 / ZIP 压缩与错误提示；`ArchiveTools.swift` 冒烟测试（7z / rar4 / rar5 列出与解压、默认目录、哈希长度、ZIP 压缩可再次列出、非法格式与目录报错）全部通过。
- 发布与更新已验证（49 项断言）：`.dmg` / 离线网页包直链、未配置仓库提示、发现新版本 / 已是最新 / 离线三种状态、发现新版本后下载按钮切换到 `releases/latest`、安装包内原生通道（`window.webkit.messageHandlers.clipnest`）检查更新、原生环境自动加 `native-app` 类隐藏演示条，控制台无报错。
- `node scripts/check.mjs` 全部通过；`node scripts/build.mjs` 生成 `dist/`；三个 workflow 的 YAML 解析通过。
- macOS 应用已在本机构建验证：通用二进制（arm64 + x86_64）、`codesign --verify --strict` 通过、实际启动后窗口正常加载 ClipNest 界面；`.dmg` 与 `.app.zip` 由 `release.yml` 的 macOS 任务在 GitHub 托管机上构建并校验。

> 账号保险箱、TOTP 和验证码仍为演示数据。桌面版剪贴板历史来自真实系统复制。只有主动检查更新时才读取版本信息，不上传剪贴板数据。

---

## 许可协议

本项目采用 [PolyForm Noncommercial License 1.0.0](./LICENSE)（源代码可见，非 OSI 开源协议）：

- **允许**：个人学习、研究、测试、娱乐等非商业用途，可修改并按相同条款分发（须保留 [LICENSE](./LICENSE) 与版权声明）。
- **禁止**：任何商业用途。
- **商业授权**：商业使用须事先取得作者书面授权，请通过 [GitHub Issues](https://github.com/chao-a-chao/clipnest/issues) 联系作者。
