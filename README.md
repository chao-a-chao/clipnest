# ClipNest · 本地桌面工具箱 / Local Desktop Toolbox

**简体中文** | [English](#english)

---

## 简体中文

ClipNest 是面向 macOS 与 Windows 的本地优先桌面工具箱，把剪贴板历史、本机密码本、截图与标注、压缩与解压、系统监控收进一个常驻菜单栏/托盘应用。无需登录、无需自建服务器；只有手动检查更新或打开外部链接时才访问网络。

### 功能

- **剪贴板历史**：`Option+V`（macOS）/ `Ctrl+Alt+Space`（Windows）唤出悬浮窗，搜索、分类、固定、再次复制；有条数与容量上限，重复复制只置顶不新增。
- **本机密码本**：备忘录式记录账号与密码，点击条目回填到当前窗口；回填内容带隐私标记，不进入剪贴板历史。
- **截图、标注与贴图**：`⇧⌘A`（macOS）/ `Ctrl+Alt+A`（Windows）框选截图并就地标注，可复制、保存 PNG 或固定到桌面；快捷键可在设置中修改。
- **压缩与解压**：预览条目、解压、文件夹压缩为 ZIP，解压前有安全预检，长任务可取消；另含哈希、Base64、JSON、时间戳、随机密码等离线工具。
- **系统监控**：CPU、内存、网络速率与启动卷空间；macOS 额外显示温度与风扇转速，并可切换温控策略（视机型支持而定）。
- **更新与诊断**：应用内手动检查更新；可导出脱敏诊断信息用于反馈问题。

### 下载

按你的平台点下面链接下载，链接永远指向最新版本：

| 平台 | 下载 | 说明 |
| --- | --- | --- |
| **macOS 13+**（Apple 芯片 / Intel） | [ClipNest-macos.dmg](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.dmg) | 推荐；打开后把 ClipNest 拖入「应用程序」。自签名、未做 Apple 公证，首次打开请右键 → 打开 |
| macOS 13+（压缩包） | [ClipNest-macos.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.zip) | 解压得到 ClipNest.app |
| **Windows x64** | [ClipNest-windows-x64-setup.exe](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-windows-x64-setup.exe) | NSIS 安装程序，默认安装到当前用户目录 |
| 离线网页版 | [ClipNest-web.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-web.zip) | 解压后打开 `index.html`，仅为演示，请勿输入真实凭据 |

历史版本与校验和见 [GitHub Releases](https://github.com/chao-a-chao/clipnest/releases)。

安装、首次授权与完整用法见 [用户指南](docs/user-guide.md)。

### 隐私

数据只保存在本机，不上传剪贴板或密码本内容。

> **注意**：剪贴板历史与密码本目前均未做应用层加密，为明文保存在本机应用数据目录。请勿在共享账户下保存敏感内容，并妥善保护本机账户与备份。未带隐私标记的密码文本仍可能被剪贴板历史记录。

旧网页演示与桌面版相互独立，演示数据不会打入桌面安装包，请勿在网页演示中输入真实凭据。

### 文档与反馈

- [用户指南](docs/user-guide.md)：安装、首次授权、核心用法与 FAQ（中文）
- [开发者指南](docs/developer-guide.md)：架构、构建与测试、CI/发布（中文）
- 问题与建议：[GitHub Issues](https://github.com/chao-a-chao/clipnest/issues)

### 许可

[PolyForm Noncommercial License 1.0.0](./LICENSE)：允许非商业用途，商业使用须事先取得作者书面授权。

---

## English

ClipNest is a local-first desktop toolbox for macOS and Windows. It brings clipboard history, a local password book, screenshots with annotation, archive compression/extraction, and system monitoring together in a single menu-bar/tray app. No sign-in and no self-hosted server required; it only reaches the network when you manually check for updates or open external links.

### Features

- **Clipboard history**: Press `Option+V` (macOS) or `Ctrl+Alt+Space` (Windows) to open a floating window. Search, categorize, pin, and copy again. History is capped by item count and size; copying the same item again only moves it to the top instead of adding a new entry.
- **Local password book**: Note-style storage for accounts and passwords. Click an entry to fill it into the current window; filled values carry a privacy flag and do not enter clipboard history.
- **Screenshots, annotation, and pinning**: Press `⇧⌘A` (macOS) or `Ctrl+Alt+A` (Windows) to select a region and annotate in place. Copy it, save as PNG, or pin it to the desktop; the shortcut can be changed in Settings.
- **Compression and extraction**: Preview entries, extract archives, and compress folders into ZIP. A safety pre-check runs before extraction, and long tasks can be cancelled. Also includes offline tools such as hashing, Base64, JSON, timestamps, and random passwords.
- **System monitor**: CPU, memory, network throughput, and boot volume space. On macOS it additionally shows temperatures and fan speeds and can switch thermal control policies (depending on model support).
- **Updates and diagnostics**: Manually check for updates inside the app, and export redacted diagnostic information for bug reports.

### Download

Click the link for your platform. Links always point to the latest release:

| Platform | Download | Notes |
| --- | --- | --- |
| **macOS 13+** (Apple silicon / Intel) | [ClipNest-macos.dmg](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.dmg) | Recommended. Drag ClipNest into Applications after opening. Self-signed and not notarized by Apple, so right-click → Open the first time |
| macOS 13+ (archive) | [ClipNest-macos.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.zip) | Unzip to get ClipNest.app |
| **Windows x64** | [ClipNest-windows-x64-setup.exe](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-windows-x64-setup.exe) | NSIS installer; installs to the current user directory by default |
| Offline web build | [ClipNest-web.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-web.zip) | Unzip and open `index.html`. Demo only — do not enter real credentials |

Older versions and checksums are on [GitHub Releases](https://github.com/chao-a-chao/clipnest/releases).

See the [User Guide](docs/user-guide.md) for installation, first-time permissions, and full usage (in Chinese).

### Privacy

All data stays on your machine. Clipboard contents and password-book entries are never uploaded.

> **Note**: Clipboard history and the password book are currently stored in plain text, without application-layer encryption, in the local app data directory. Do not store sensitive content under shared accounts, and protect your local account and backups. Password text copied by other apps without a privacy flag may still be recorded in clipboard history.

The old web demo is independent of the desktop app. Demo data is not included in desktop packages, so never enter real credentials in the web demo.

### Docs and feedback

- [User Guide](docs/user-guide.md): installation, first-time permissions, core usage, and FAQ (Chinese)
- [Developer Guide](docs/developer-guide.md): architecture, build and test, CI/release (Chinese)
- Questions and suggestions: [GitHub Issues](https://github.com/chao-a-chao/clipnest/issues)

### License

[PolyForm Noncommercial License 1.0.0](./LICENSE): noncommercial use is permitted; commercial use requires prior written permission from the author.
