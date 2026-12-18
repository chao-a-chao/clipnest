# ClipNest · 剪贴板、账号保险箱与常用工具

本地静态网页 + macOS 原生外壳，无第三方依赖、无需登录、不使用数据库。浏览器直接打开 `home.html` 或 `index.html` 即可点击使用；也可以从 GitHub Releases 下载 `ClipNest-<版本>.dmg` 安装到「应用程序」。

- **产品首页** `home.html`：品牌介绍、下载 macOS 安装包 / 离线网页包 / 检查更新按钮、更新日志
- **应用界面** `index.html`：剪贴板历史、账号保险箱三栏、填充 HUD、验证码 HUD、常用工具、设置
- **设计规格** `design-spec.html`：四个页面线框图、本地存储结构、填充配方格式、交互约定
- **常用工具**：解压常见压缩包（ZIP / RAR / 7Z / TAR / GZ / BZ2 / XZ 等）、压缩为 ZIP、文件哈希校验、Base64 / JSON / 时间戳 / 随机密码
- **macOS 应用** `macos/`：Swift + WKWebView 菜单栏应用（不在程序坞显示图标，含本机文件工具与登录时自动启动），由流水线编译、临时签名并打包为 `.app` / `.dmg`
- **打赏支持**：产品首页打赏区块与应用内打赏弹窗，展示微信收款码，金额随意、完全自愿

## 文件

| 文件 | 内容 |
| --- | --- |
| `home.html` | 产品首页：下载 macOS 安装包、在线使用、检查更新、部署与发布入口、更新日志 |
| `index.html` | 应用界面：剪贴板页、保险箱三栏、填充 HUD、验证码 HUD、常用工具、设置（含「关于与更新」） |
| `styles.css` | 界面样式（Apple HIG 风格，浅色 / 深色） |
| `app.js` | 应用数据、交互逻辑、本地保存与更新检查 |
| `tools.js` | 常用工具前端逻辑：压缩包列表 / 解压 / 压缩、哈希、Base64、JSON、时间戳、随机密码，以及原生通道调用 |
| `config.js` | 发布配置：`name` / `version` / `repo` / `pagesUrl`（当前 `repo: 'chao2949717794-arch/clipnest'`） |
| `release.js` | 无依赖的发布辅助：解析 GitHub 链接、比较版本、读取 `version.json` 检查更新；在安装包内走原生通道 |
| `version.json` | 版本唯一数据源：版本号、发布日期、更新说明、发布产物文件名（`dmg` / `macos` / `web` / `icon`） |
| `manifest.webmanifest` | PWA 清单（名称、主题色、图标） |
| `design-spec.html` | 设计规格：线框图、本地存储结构、填充配方格式、交互约定 |
| `fill-recipe.schema.json` | 填充配方 JSON Schema（Draft 2020-12） |
| `fill-recipes.example.json` | 企业微信、两步登录 OA 两份示例配方 |
| `assets/` | 品牌图标：`icon.svg`、`icon-maskable.svg`、多尺寸 PNG（32–1024）、`apple-touch-icon.png`、`icon.icns`；打赏收款码 `donate-wechat.jpg`（已裁剪到二维码白卡区域） |
| `macos/Sources/main.swift` | macOS 外壳：菜单栏图标（NSStatusItem）+ 控制面板窗口（WKWebView）；点击图标 / 再次打开应用展开面板，关闭只隐藏；右键菜单与「登录时自动启动」（SMAppService）；外链交默认浏览器；原生通道处理「检查更新」、文件选择、压缩包工具、哈希、ZIP 压缩、访达定位与登录项 |
| `macos/Sources/ArchiveTools.swift` | 本机文件工具实现：调用系统 `tar`（libarchive）列出 / 解压压缩包、`ditto` 压缩目录为 ZIP、CryptoKit 分块计算 MD5 / SHA-1 / SHA-256 / SHA-512 |
| `macos/Info.plist` | 应用信息模板（`LSUIElement` 隐藏程序坞图标；`__VERSION__` / `__BUILD__` 由构建脚本替换） |
| `macos/scripts/build-macos.sh` | 构建 `ClipNest.app`（arm64 + x86_64 通用二进制）、临时签名、打包 `.zip` 与 `.dmg` |
| `scripts/check.mjs` | 项目自检：JSON 可解析、版本与产物名一致、页面引用与关键资源存在 |
| `scripts/build.mjs` | 生成 `dist/` 静态站点并写入构建信息（commit / ref / runId / builtAt） |
| `.github/workflows/ci.yml` | CI：网页校验与构建 + macOS 应用与 `.dmg` 构建验证，上传 artifact |
| `.github/workflows/pages.yml` | 部署：推送到 `main` 后构建并发布到 GitHub Pages |
| `.github/workflows/release.yml` | 发布：`web` 与 `macos` 两个构建任务 + `publish` 汇总发布 GitHub Release |

## 快速体验

1. 打开 `home.html` 查看产品首页：点「下载 macOS 安装包」「离线网页包」「检查更新」「部署与发布」。
2. 打开 `index.html`，默认进入剪贴板历史页。
3. 点击左侧「账号保险箱」直接进入三栏，无需主密码或 Touch ID 解锁。
4. 在账号详情点击「填充到当前窗口」，或按 `⌘⇧F`：
   - 用 `↑` `↓` 选择账号，`Enter` 填充，`Esc` 取消；
   - 选中管理员等高权限账号会先进入确认层（普通账号直接填入）；
   - 填充完成停在「已填入 2 个字段 · 未自动提交」，需由用户点击登录。
5. 在模拟目标窗口点击「识别验证码」，或按 `⌘⇧V`：
   - 查看识别结果、置信度与可编辑输入框；
   - 点击「重新识别」可看到置信度从 92% 变为 68%，提示先核对；
   - 点击「填入验证码」回到目标窗口，验证码已填入；也可点「复制验证码」手动粘贴。
6. 点击左侧「常用工具」：文本工具（Base64 / JSON / 时间戳 / 随机密码）在网页版即可使用；压缩包、哈希与 ZIP 压缩在 macOS 安装包内使用。
7. 网页版页面底部「场景演示」可直接跳转到：剪贴板 / 保险箱三栏 / 填充 HUD / 填充失败 / 验证码 HUD，并可切换深浅色；安装包内自动隐藏该演示条。
8. 设置页底部「关于与更新」卡片显示版本号与运行方式，可点「检查更新」「下载更新」「打赏支持」，并进入产品首页与部署说明。

### macOS 安装包

- 从 [Releases](https://github.com/chao2949717794-arch/clipnest/releases) 下载 `ClipNest-<版本>.dmg`，打开后把 `ClipNest` 拖入「应用程序」。
- 安装包为**临时签名（ad-hoc）**、未做 Apple 开发者签名与公证，首次打开请右键 → 打开；或执行 `xattr -dr com.apple.quarantine /Applications/ClipNest.app`。
- 应用窗口 1280×860，最小 980×660；菜单含「编辑（剪切 / 拷贝 / 粘贴 / 全选）」「显示（回到主界面 / 重新载入）」「窗口」。
- 安装包内注入 `window.__CLIPNEST_NATIVE__` 并给 `<html>` 加 `native-app` 类：隐藏底部演示场景条，标题栏与「关于与更新」显示真实版本号与「macOS 安装包 · 本机工具可用」。
- **菜单栏应用**：`Info.plist` 设 `LSUIElement`，不在程序坞（Dock）显示图标，只在屏幕顶部菜单栏右侧显示小图标（SF Symbol `clipboard` 模板图标）；仍会出现在启动台、「应用程序」与访达中。
- **控制面板**：点击菜单栏图标展开 / 收起（面板可见且应用在前台时收起）；从启动台 / 应用程序 / 访达打开，或应用已在运行时再点一次（`applicationShouldHandleReopen`），都会自动展开面板；点窗口关闭按钮只隐藏面板（`windowShouldClose` 返回 `false`），应用继续在菜单栏待命。
- **菜单栏右键菜单**：打开 / 隐藏控制面板、登录时自动启动（勾选态）、退出 ClipNest。
- **登录时自动启动**：设置页「启动与后台」开关或右键菜单切换，底层为 `SMAppService.mainApp`（macOS 13+）；通过登录项拉起时（`keyAELaunchedAsLogInItem` 事件或 `--autostart` 参数）只在后台待命、不弹出面板。若应用不在「应用程序」文件夹，注册会失败并给出中文提示。
- 应用内的网页资源打包在 `ClipNest.app/Contents/Resources/web/`；站内 `file://` 链接留在窗口内，`http(s)` 链接（Releases、在线地址等）交给默认浏览器打开。
- 应用内「检查更新」通过原生通道读取 `https://<owner>.github.io/<repo>/version.json`，不受 `file://` 下 `fetch` 限制；离线直接双击 `index.html` 时仍显示「离线或本地预览」。
- 文件类工具通过同一原生通道（`window.webkit.messageHandlers.clipnest`）调用本机能力，文件不上传、不联网。
- 本地复现：`bash macos/scripts/build-macos.sh`，产物在 `release/`。

## 下载 / 部署 / 更新按钮

| 入口 | 位置 | 行为 |
| --- | --- | --- |
| 下载 macOS 安装包 | `home.html` hero 与「下载、部署与更新」 | 直链 `releases/download/v<版本>/ClipNest-<版本>.dmg`；未配置 `repo` 时提示先填写 `config.js` |
| 离线网页包 | `home.html`「下载、部署与更新」 | 直链 `releases/download/v<版本>/ClipNest-web-<版本>.zip` |
| 在线使用 | `home.html` 导航与 hero | 打开 `index.html` |
| 检查更新 | `home.html` hero 与「下载、部署与更新」、应用设置「关于与更新」 | 读取 `version.json` 与当前版本比较，显示「发现新版本 vX」或「已是最新版本 vX」；发现新版本后下载按钮改指 `releases/latest`；离线 / `file://` 预览显示「离线或本地预览」 |
| 下载更新 | 应用设置「关于与更新」 | 直链当前版本 `.dmg`；发现新版本后改指 `releases/latest` |
| 部署与发布 | `home.html#deploy`、应用设置链接 | 展示 Releases / Actions / GitHub Pages 链接与部署说明 |

发布链接解析顺序：`config.js` 的 `repo` → 若站点托管在 `*.github.io` 则自动从域名与路径推导 `owner/repo` → 都取不到时保持未配置状态并给出提示。

## GitHub 构建流水线

### 首次上线（三步）

1. 在 `config.js` 填入仓库：`repo: 'chao2949717794-arch/clipnest'`（当前已填好；`pagesUrl` 留空，默认 `https://chao2949717794-arch.github.io/clipnest/`）。
2. 推送代码到 GitHub 的 `main` 分支。
3. 仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。

之后每次推送到 `main`：`ci.yml` 自动校验网页并在 `macos-latest` 上构建 `ClipNest.app` 与 `.dmg`（验证签名、通用二进制与 dmg 完整性）；`pages.yml` 自动把 `dist/` 部署到 GitHub Pages。

### 发布新版本

1. 修改 `config.js` 的 `version` 与 `version.json` 的 `version`、`releasedAt`、`notes`、`assets`（四个产物名必须包含新版本号，`scripts/check.mjs` 会校验）。
2. 同步页面上的版本号：`index.html`、`home.html`（`scripts/check.mjs` 会检查 `v<version>` 是否出现）。
3. 提交并打标签：

   ```bash
   git commit -am "release: v0.6.0"
   git tag v0.6.0
   git push origin main --tags
   ```

4. `release.yml` 触发，三个任务：
   - `web`（ubuntu）：校验标签与 `version.json` 一致 → 语法 / 自检 / 配方 Schema 校验 → 构建 `dist/` → 打包 `ClipNest-web-<版本>.zip`、`ClipNest-<版本>.icns`、`ClipNest-<版本>-icon.png`、`version.json`；
   - `macos`（macos-latest）：构建 `dist/` → `macos/scripts/build-macos.sh` 编译通用二进制、临时签名、打包 `ClipNest-<版本>.dmg` 与 `ClipNest-<版本>-macos.zip` → 解压 zip 校验签名 / 架构 / 版本号、`hdiutil verify` 校验 dmg；
   - `publish`（ubuntu）：合并两个任务的产物，生成 `SHA256SUMS.txt`，创建或更新 GitHub Release（含上述全部文件）。
5. 需要重发某个已存在标签时，在 Actions 里手动运行 **Release** 并填写 `tag`（如 `v0.6.0`）。

> `dist/`、`build/`、`release/` 已被 `.gitignore` 忽略，构建产物只存在于 CI 与本地构建，不进入版本库。

## 无法自动填充时：手动复制粘贴

自动填充失败或目标不支持写入（如微信小程序、跨域 iframe、未识别控件）时，提供三处固定复制入口，保证仍能手动完成登录：

- **保险箱详情**：主按钮旁固定「复制密码」「复制用户名」，TOTP 卡片带独立复制；下方有复制粘贴提示条；账号、密码（显示后）、动态码文本均可直接选中复制（`user-select: text`）。
- **填充 HUD**：底部固定「手动复制」；目标窗口字段下方固定「自动填充没生效？手动复制账号密码」。手动复制面板逐项列出账号 / 密码 / 动态码，各有「复制」按钮（点击后变为「已复制」）、密码显示切换，以及三步粘贴说明。
- **填充失败场景**：Dock 的「填充失败」模拟无法自动填充的登录页——目标窗口与 HUD 显示“无法自动填充”，HUD 自动展开手动复制面板；此时在列表选账号只会打开复制面板，不会假装填入成功。
- **验证码 HUD**：识别结果可先修改，再点「复制验证码」粘贴到登录页。
- 每次复制都用 Toast 说明下一步（“已复制，去登录页按 ⌘V 粘贴”），密码复制提示 30 秒后自动清除剪贴板且不写入历史。

## 打赏支持

- **产品首页**：导航「打赏支持」与页脚链接跳到 `#donate` 区块——左侧说明（完全免费、无付费版、不收集信息），右侧微信收款码卡片（`assets/donate-wechat.jpg`），移动端自动改为单列。
- **应用内**：设置页「关于与更新」卡片新增「打赏支持」按钮，点击打开打赏弹窗（二维码 + 微信扫码支付 + 自愿说明）；支持 Esc、点击遮罩、关闭按钮三种方式关闭，关闭后焦点回到按钮。
- 收款码为静态图片，不发起任何网络请求、不接入支付 SDK；打赏完全自愿，不影响任何功能。

## 常用工具

侧边栏「常用工具」包含四张卡片，文件类工具只在 macOS 安装包内可用，网页版会显示提示并禁用选择按钮；文本工具在网页版与安装包内都可用。

| 工具 | 能力 | 实现 |
| --- | --- | --- |
| 解压压缩包 | 选择压缩包后先列出前 500 个条目与总数，可改解压目录（默认在同目录新建去后缀文件夹，重名自动加序号），一键解压并显示文件数 | `ArchiveTools.listEntries` / `extract` 调用系统 `/usr/bin/tar`（bsdtar + libarchive，支持 zip、7z、rar4/rar5、tar、gz、bz2、xz 等） |
| 压缩为 ZIP | 选择文件夹后在同目录生成 `<文件夹名>.zip`，完成后可在访达中显示 | `ArchiveTools.zipFolder` 调用 `/usr/bin/ditto -c -k --keepParent --norsrc --noextattr --noacl`，避免 `._*` 资源分叉条目 |
| 文件哈希校验 | 选择任意文件，计算并展示 MD5 / SHA-1 / SHA-256 / SHA-512，逐项可复制 | `ArchiveTools.hashes` 用 CryptoKit 分块（1 MB）读取 |
| 文本工具 | Base64 编解码（UTF-8，支持中文）、JSON 格式化 / 压缩与错误定位、Unix 时间戳 ↔ 本地 / UTC 时间、随机密码（可选长度与字符类别，`crypto.getRandomValues` + 拒绝采样，保证每类至少一个） | 纯前端 `tools.js`，不联网 |

原生通道协议：前端 `postMessage({ action, callId, ...params })`，Swift 完成后回调 `window.__clipnestNativeResolve({ id, payload, error })`；支持 `fetchVersion`、`pickArchive`、`pickFile`、`pickFolder`、`chooseFolder`、`listArchive`、`extractArchive`、`hashFile`、`zipFolder`、`reveal`。解压 / 压缩 / 哈希在后台队列执行，错误统一转成中文提示（无法识别格式、已加密、文件不完整、找不到文件等）。

## 本地保存

- 数据存放在浏览器 `localStorage` 的 `clipnest.local.v1` 键，一份 JSON 包含 `systems`、`clipboardItems` 与 `settings`；主题单独存在 `clipnest-theme`。
- 固定、删除、清空历史、收藏、填充后更新「最近使用」、切换开关、修改保留时长都会立即写回；刷新页面后保持。macOS 安装包内使用 `WKWebView` 默认数据存储，同样保存在本机。
- 设置页「本地数据」可导出 `clipnest-local-data.json` 或一键恢复演示数据（清除本机保存并重载）。
- 当前保存的都是测试数据，因此不做加密与密钥管理；清除站点数据会同时清空已保存内容。

## 关键约定

- 无需登录，打开即用；不设主密码与锁定态。
- 密码不进入剪贴板历史；自身复制密码时标记 transient / concealed 并 30 秒后清除。
- 填充只在目标系统匹配且用户选定账号后发生；高权限账号需二次确认；默认不自动提交。
- 验证码只做用户触发的本地 OCR 辅助；滑块、点选、拼图类验证码不自动破解。
- 配方是本地声明式数据，不含凭据、不执行脚本、不使用屏幕坐标；`submit` 固定为 `manual`。
- 版本号以 `version.json` 为唯一数据源，`config.js` 的 `version` 与 `assets` 中的产物名必须与之一致。

## 验证

- 应用已用无头 Chrome 走通：剪贴板筛选 / 搜索 / 固定 / 删除 / 清空 → 保险箱免登录打开 → 管理员确认 → 填充 → 验证码识别 / 低置信度 → 填入，控制台无报错。
- 手动复制回退已验证（41 项断言）：填充失败场景自动展开面板、账号 / 密码 / 动态码复制与提示、密码显示切换、文本可选中、复制面板与验证码复制、正常填充不受影响，控制台无报错。
- 本地保存已验证（36 项断言）：修改后刷新页面，剪贴板、收藏、最近使用、开关与保留时长均恢复；恢复演示数据后回到初始状态。
- 打赏功能已验证（22 项断言）：首页导航 / 页脚入口、打赏区块与二维码加载（835px）、移动端无横向溢出、应用内弹窗打开 / Esc / 遮罩 / 关闭按钮关闭与焦点回归，深浅色截图检查正常。
- 常用工具已验证（79 项断言，含设置页登录项开关）：网页版文本工具（Base64 中文往返、JSON 格式化 / 压缩 / 错误提示、时间戳双向转换、随机密码长度与字符类别）、网页版文件工具提示与按钮禁用、原生通道桩测试压缩包列表 / 解压 / 哈希 / ZIP 压缩与错误提示；`ArchiveTools.swift` 冒烟测试（7z / rar4 / rar5 列出与解压、默认目录、哈希长度、ZIP 压缩可再次列出、非法格式与目录报错）全部通过。
- 发布与更新已验证（49 项断言）：`.dmg` / 离线网页包直链、未配置仓库提示、发现新版本 / 已是最新 / 离线三种状态、发现新版本后下载按钮切换到 `releases/latest`、安装包内原生通道（`window.webkit.messageHandlers.clipnest`）检查更新、原生环境自动加 `native-app` 类隐藏演示条，控制台无报错。
- `node scripts/check.mjs` 全部通过；`node scripts/build.mjs` 生成 `dist/`；三个 workflow 的 YAML 解析通过。
- macOS 应用已在本机构建验证：通用二进制（arm64 + x86_64）、`codesign --verify --strict` 通过、实际启动后窗口正常加载 ClipNest 界面；`.dmg` 与 `.app.zip` 由 `release.yml` 的 macOS 任务在 GitHub 托管机上构建并校验。

> 所有账号、密码、TOTP、验证码、系统域名均为虚构测试数据；应用不会访问真实剪贴板、辅助功能或屏幕录制，也不请求外部服务（「检查更新」只读取同目录或线上的 `version.json`；常用工具的文件处理全部在本机完成）。
