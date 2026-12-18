# ClipNest · 剪贴板与账号保险箱

本地静态原型，无依赖、无网络请求、无需登录、不使用数据库。直接用浏览器打开 `home.html` 或 `index.html` 即可点击使用。

- **产品首页** `home.html`：品牌介绍、下载 / 部署 / 检查更新按钮、更新日志
- **应用原型** `index.html`：剪贴板历史、账号保险箱三栏、填充 HUD、验证码 HUD、设置
- **设计规格** `design-spec.html`：四个页面线框图、本地存储结构、填充配方格式、交互约定

## 文件

| 文件 | 内容 |
| --- | --- |
| `home.html` | 产品首页：下载 macOS 版、在线使用、检查更新、部署与发布入口、更新日志 |
| `index.html` | 可点击的高保真原型：剪贴板页、保险箱三栏、填充 HUD、验证码 HUD、设置（含「关于与更新」） |
| `styles.css` | 原型样式（Apple HIG 风格，浅色 / 深色） |
| `app.js` | 原型数据、交互逻辑、本地保存与更新检查 |
| `config.js` | 发布配置：`name` / `version` / `repo` / `pagesUrl`（发布前把 `repo` 改成 `owner/repo`） |
| `release.js` | 无依赖的发布辅助：解析 GitHub 链接、比较版本、读取 `version.json` 检查更新 |
| `version.json` | 远端版本数据源：版本号、发布日期、更新说明、发布包文件名 |
| `manifest.webmanifest` | PWA 清单（名称、主题色、图标） |
| `design-spec.html` | 设计规格：线框图、本地存储结构、填充配方格式、交互约定 |
| `fill-recipe.schema.json` | 填充配方 JSON Schema（Draft 2020-12） |
| `fill-recipes.example.json` | 企业微信、两步登录 OA 两份示例配方 |
| `assets/` | 品牌图标：`icon.svg`、`icon-maskable.svg`、多尺寸 PNG（32–1024）、`apple-touch-icon.png`、`icon.icns` |
| `scripts/check.mjs` | 项目自检：JSON 可解析、版本号一致、页面引用与关键资源存在 |
| `scripts/build.mjs` | 生成 `dist/` 静态站点并写入构建信息（commit / ref / runId / builtAt） |
| `.github/workflows/ci.yml` | CI：语法检查、配方 Schema 校验、项目自检、构建并上传 `clipnest-dist` artifact |
| `.github/workflows/pages.yml` | 部署：推送到 `main` 后构建并发布到 GitHub Pages |
| `.github/workflows/release.yml` | 发布：推送 `v*` 标签后校验版本、构建、打包并创建 GitHub Release |

## 快速体验

1. 打开 `home.html` 查看产品首页：点「下载 macOS 版」「检查更新」「部署与发布」。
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
6. 页面底部「原型场景」可直接跳转到：剪贴板 / 保险箱三栏 / 填充 HUD / 填充失败 / 验证码 HUD，并可切换深浅色。
7. 设置页底部「关于与更新」卡片可点「检查更新」「下载更新」，并进入产品首页与部署说明。

其他交互：剪贴板类型筛选、搜索、固定、删除、清理未固定记录；保险箱系统搜索、标签筛选、角色分组、点击眼睛显示密码、复制、收藏；设置页开关、保留时长、导出 JSON、恢复演示数据、清空历史。

## 下载 / 部署 / 更新按钮

| 入口 | 位置 | 行为 |
| --- | --- | --- |
| 下载 macOS 版 | `home.html` hero 与「下载与部署」 | 未配置 `repo` 时提示先填写 `config.js`；配置后跳转 `https://github.com/<repo>/releases/latest` |
| 在线使用 | `home.html` 导航与 hero | 打开 `index.html` |
| 检查更新 | `home.html` hero 与「下载与部署」、应用设置「关于与更新」 | 读取 `version.json` 与当前版本比较，显示「发现新版本 vX」或「已是最新版本 vX」；离线 / `file://` 预览显示「离线或本地预览」 |
| 下载更新 | 应用设置「关于与更新」 | 同「下载 macOS 版」，配置 `repo` 后直达最新 Release |
| 部署与发布 | `home.html#deploy`、应用设置链接 | 展示 Releases / Actions / GitHub Pages 链接与部署说明 |

发布链接解析顺序：`config.js` 的 `repo` → 若站点托管在 `*.github.io` 则自动从域名与路径推导 `owner/repo` → 都取不到时保持未配置状态并给出提示。

## GitHub 构建流水线

### 首次上线（三步）

1. 在 `config.js` 填入仓库：`repo: 'chao2949717794-arch/clipnest'`（当前已填好；`pagesUrl` 留空，默认 `https://chao2949717794-arch.github.io/clipnest/`）。
2. 推送代码到 GitHub 的 `main` 分支。
3. 仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。

之后每次推送到 `main`：`ci.yml` 自动校验并构建；`pages.yml` 自动把 `dist/` 部署到 GitHub Pages；`home.html` 与设置页的链接随之生效。

### 发布新版本

1. 修改 `config.js` 的 `version` 与 `version.json` 的 `version`、`releasedAt`、`notes`、`assets`（两处版本号必须一致，`scripts/check.mjs` 会校验）。
2. 同步页面上的版本号：`index.html` 标题栏、`home.html` 版本标注（`scripts/check.mjs` 会检查 `v<version>` 是否出现）。
3. 提交并打标签：

   ```bash
   git commit -am "release: v0.3.0"
   git tag v0.3.0
   git push origin main --tags
   ```

4. `release.yml` 触发：校验标签与 `version.json` 一致 → 检查与构建 → 打包 `ClipNest-web-<version>.zip`、`ClipNest-<version>.icns`、`ClipNest-<version>-icon.png`、`version.json`、`SHA256SUMS.txt` → 创建或更新 GitHub Release。
5. 需要重发某个已存在标签时，在 Actions 里手动运行 **Release** 并填写 `tag`（如 `v0.2.0`）。

> `dist/` 与 `release/` 已被 `.gitignore` 忽略，构建产物只存在于 CI 与本地构建，不进入版本库。

## 无法自动填充时：手动复制粘贴

自动填充失败或目标不支持写入（如微信小程序、跨域 iframe、未识别控件）时，提供三处固定复制入口，保证仍能手动完成登录：

- **保险箱详情**：主按钮旁固定「复制密码」「复制用户名」，TOTP 卡片带独立复制；下方有复制粘贴提示条；账号、密码（显示后）、动态码文本均可直接选中复制（`user-select: text`）。
- **填充 HUD**：底部固定「手动复制」；目标窗口字段下方固定「自动填充没生效？手动复制账号密码」。手动复制面板逐项列出账号 / 密码 / 动态码，各有「复制」按钮（点击后变为「已复制」）、密码显示切换，以及三步粘贴说明。
- **填充失败场景**：Dock 的「填充失败」模拟无法自动填充的登录页——目标窗口与 HUD 显示“无法自动填充”，HUD 自动展开手动复制面板；此时在列表选账号只会打开复制面板，不会假装填入成功。
- **验证码 HUD**：识别结果可先修改，再点「复制验证码」粘贴到登录页。
- 每次复制都用 Toast 说明下一步（“已复制，去登录页按 ⌘V 粘贴”），密码复制提示 30 秒后自动清除剪贴板且不写入历史。

## 本地保存

- 数据存放在浏览器 `localStorage` 的 `clipnest.local.v1` 键，一份 JSON 包含 `systems`、`clipboardItems` 与 `settings`；主题单独存在 `clipnest-theme`。
- 固定、删除、清空历史、收藏、填充后更新「最近使用」、切换开关、修改保留时长都会立即写回；刷新页面后保持。
- 设置页「本地数据」可导出 `clipnest-local-data.json` 或一键恢复演示数据（清除本机保存并重载）。
- 当前保存的都是测试数据，因此不做加密与密钥管理；清除浏览器站点数据会同时清空已保存内容。

## 关键约定

- 无需登录，打开即用；不设主密码与锁定态。
- 密码不进入剪贴板历史；自身复制密码时标记 transient / concealed 并 30 秒后清除。
- 填充只在目标系统匹配且用户选定账号后发生；高权限账号需二次确认；默认不自动提交。
- 验证码只做用户触发的本地 OCR 辅助；滑块、点选、拼图类验证码不自动破解。
- 配方是本地声明式数据，不含凭据、不执行脚本、不使用屏幕坐标；`submit` 固定为 `manual`。
- 版本号以 `version.json` 为唯一数据源，`config.js` 的 `version` 必须与之一致。

## 验证

- 原型已用无头 Chrome 走通：剪贴板筛选 / 搜索 / 固定 / 删除 / 清空 → 保险箱免登录打开 → 管理员确认 → 填充 → 验证码识别 / 低置信度 → 填入，控制台无报错。
- 手动复制回退已验证（41 项断言）：填充失败场景自动展开面板、账号 / 密码 / 动态码复制与提示、密码显示切换、文本可选中、复制面板与验证码复制、正常填充不受影响，控制台无报错。
- 本地保存已验证（35 项断言）：修改后刷新页面，剪贴板、收藏、最近使用、开关与保留时长均恢复；恢复演示数据后回到初始状态。
- 发布与更新已验证（36 项断言）：未配置仓库时的提示、配置仓库后的链接解析、`version.json` 读取、发现新版本 / 已是最新 / 离线三种状态、`home.html` 与设置页按钮联动，控制台无报错。
- `node scripts/check.mjs` 全部通过；`node scripts/build.mjs` 生成 `dist/`；三个 workflow 的 YAML 解析通过。

> 所有账号、密码、TOTP、验证码、系统域名均为虚构测试数据；原型不会访问真实剪贴板、辅助功能或屏幕录制，也不请求外部服务（「检查更新」只读取同目录的 `version.json`）。
