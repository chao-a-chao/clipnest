# ClipNest 仓库元数据建议（待所有者手动应用）

背景：GitHub 仓库 `chao-a-chao/clipnest` 的描述仍停留在旧网页原型阶段，与当前 v0.13.0 桌面产品定位不符。自动化集成没有修改仓库设置的权限（403），以下文本已备好，请仓库所有者按第 5 节步骤在 GitHub 网页端手动应用。本文件只是建议稿，不会自动生效。

## 1. 仓库描述（Description，≤350 字符）

中文版（推荐，107 字符）：

> ClipNest · 本地优先的 macOS / Windows 桌面工具箱：剪贴板历史、本机密码本、截图与标注贴图、压缩与解压、系统监控与 macOS 温控。Tauri 2 + Rust，无需登录，数据只存本机。

English variant（278 字符）：

> ClipNest — a local-first desktop toolbox for macOS & Windows: clipboard history, on-device password notebook, screenshot annotation & pinning, archive tools, and system monitoring with macOS fan/thermal control. Built with Tauri 2 + Rust. No account, data stays on your machine.

注意：描述中不要写「开源」字样——本项目为 PolyForm Noncommercial（源代码可见、非 OSI 开源协议），避免误导；也不要承诺加密，剪贴板历史与密码本为本机明文保存（见 README 隐私说明）。

## 2. Topics（建议 10–12 个）

```
clipboard-manager
tauri
rust
macos
windows
screenshot
productivity
desktop-app
local-first
password-manager
system-monitor
archive-tool
```

取舍说明：前 7 个为核心检索词；`local-first`、`desktop-app` 体现定位；`password-manager` 流量大但易与云端密码管理器混淆，如介意可换成 `notes`。Topics 只能用小写字母、数字与连字符，每个 ≤50 字符，最多 20 个。

## 3. 主页 URL（Homepage）

`config.js` 当前为 `repo: 'chao-a-chao/clipnest'`、`pagesUrl: ''`（留空时从 `*.github.io` 域名推导）。`pages.yml` 在推送到 `main` 后把 `dist/` 发布到 GitHub Pages，产品首页为 `home.html`，因此建议 Homepage 填：

```
https://chao-a-chao.github.io/clipnest/home.html
```

应用前请先在浏览器确认该地址可打开（Pages 已启用且最近一次部署成功）；若站点根路径已能正确呈现首页，也可改填 `https://chao-a-chao.github.io/clipnest/`。若日后绑定自定义域名，同步更新此处与 `config.js` 的 `pagesUrl`。

## 4. 社交预览与截图清单

GitHub 社交预览图（Settings → Social preview）建议 1280×640 PNG，内容：一句话定位 + 悬浮窗/主界面截图拼图 + 平台标识（macOS / Windows）。制作前先按 README「截图」占位表补齐真实截图（虚构数据、勿含真实剪贴板/密码），存放到 `docs/screenshots/`：

- [ ] `docs/screenshots/popup-clipboard.png` — 悬浮窗剪贴板列表（约 1200×900）
- [ ] `docs/screenshots/main-window.png` — 主界面工具箱（约 1600×1100）
- [ ] `docs/screenshots/screenshot-annotate.png` — 截图标注（约 1600×1000）
- [ ] `docs/screenshots/pin.png` — 桌面贴图（约 1000×800）
- [ ] `docs/screenshots/notes.png` — 密码本，全部虚构账号（约 1600×1100）
- [ ] `docs/screenshots/monitor.png` — 系统监控/温控（约 1600×1100）
- [ ] `docs/screenshots/archive.png` — 压缩与解压/预检提示（约 1600×1100）
- [ ] 社交预览图 1280×640（由上图拼图导出，单独上传，不必入库）
- [ ] 截图完成后把 README 占位表替换为图片引用，并检查浅色/深色下均可读

## 5. 所有者操作步骤（GitHub 网页端，约 5 分钟）

1. 打开仓库主页 `https://github.com/chao-a-chao/clipnest`，点击右侧 **About** 区的齿轮图标（⚙）。
2. **Description**：粘贴第 1 节中文版（或英文版）。
3. **Website**：填第 3 节主页 URL（先确认可访问）。
4. **Topics**：逐个输入第 2 节标签并回车添加；删掉与原型相关的旧标签（如有 `prototype`、`demo` 等）。
5. 勾选 **Releases**（建议同时勾选 Packages 之外的内容按需），保存 **Save changes**。
6. 进入 **Settings → General → Social preview**，上传第 4 节的 1280×640 预览图（截图补齐后再做也可）。
7. 回到仓库主页核对：描述、主页链接、Topics 显示正确；README 顶部定位与描述一致；Releases 中 v0.13.0 资产齐全（dmg / macos.zip / windows setup / web.zip / SHA256SUMS）。
8. （可选）**Settings → Pages** 确认 Source 为 GitHub Actions 且部署成功；**Settings → General → Features** 按需开启 Issues（反馈入口已在 README/设置页引用）。

完成后可删除或保留本文件作为记录；若保留，建议在本文件顶部注明已应用日期。
