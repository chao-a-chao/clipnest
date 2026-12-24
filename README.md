# ClipNest · 本地桌面工具箱

ClipNest 是面向 macOS 与 Windows 的本地优先桌面工具箱，把剪贴板历史、本机密码本、截图与标注、压缩与解压、系统监控（macOS 另有风扇/温控）收进一个常驻托盘/菜单栏应用。无需登录、无需自建服务器；只有手动检查更新或打开外部链接时才访问网络。

当前版本：**v0.13.0**（见 [`version.json`](./version.json)，版本唯一数据源）。

> 桌面版与旧网页演示相互独立：账号保险箱、自动填充、验证码等网页演示数据不会打入桌面安装包，请勿在网页演示中输入真实凭据。

## 功能

- **剪贴板历史**：全局快捷键唤出悬浮窗（macOS `Option+V`，Windows `Ctrl+Alt+Space`），搜索、分类、固定、再次复制、删除与清理；最多保留 100 条、总占用上限 128 MiB、单条上限 32 MiB，并有重复内容去重（只置顶不新增），避免大图/长文本无限占用磁盘。方向键选择、回车粘贴、Esc 收起。
- **本机密码本**：备忘录式记录标题、账号、密码、备注与回填方式；从悬浮窗点击条目即可回填到当前窗口（macOS 借助辅助功能区分账号框/密码框），回填内容带隐私标记、不进入剪贴板历史。
- **截图、标注与贴图**：`⇧⌘A`（macOS）/ `Ctrl+Alt+A`（Windows）框选截图，就地标注（矩形、椭圆、线条、箭头、铅笔、马克笔、文字、马赛克、高斯模糊、橡皮擦等），确认后写入系统剪贴板并记入历史；也可保存 PNG 或固定（Pin）到桌面，支持缩放、旋转、翻转、透明度与鼠标穿透。截图快捷键可在设置中录入修改。
- **压缩与解压**：预览压缩包条目、一键解压、文件夹压缩为 ZIP；解压前有安全预检（条目数上限 10000 项、解压后总大小上限 2 GiB、压缩比与路径穿越/链接逃逸等风险会被拦截并提示），长任务显示进度且可取消。另含文件哈希（MD5 / SHA-1 / SHA-256 / SHA-512）、Base64、JSON、时间戳、随机密码等离线文本工具。
- **系统监控与温控**：CPU、内存、网络速率、启动卷空间；macOS 额外显示 CPU/GPU/SoC/电池温度与风扇转速，可在系统自动、手动、智能曲线之间切换（视机型固件支持而定）。macOS 剪贴板监听采用自适应轮询，空闲时降低频率以省电。
- **更新与诊断**：应用内手动检查更新（签名校验后安装并重启）；可导出脱敏诊断信息用于反馈问题（不包含剪贴板内容与密码本内容）。

## 下载与安装

到 [GitHub Releases](https://github.com/chao-a-chao/clipnest/releases) 下载对应平台安装包：

| 平台 | 文件（v0.13.0） | 说明 |
| --- | --- | --- |
| macOS 13+ | `ClipNest-0.13.0.dmg`（或 `ClipNest-0.13.0-macos.zip`） | 通用二进制（arm64 + x86_64）；自签名证书签名，未做 Apple 开发者签名与公证，首次打开可能需要在系统设置中允许 |
| Windows x64 | `ClipNest-0.13.0-windows-x64-setup.exe` | NSIS 安装程序，默认安装到当前用户目录；面板使用 WebView2，缺失时安装程序需联网获取微软引导程序 |

首次运行的权限授权（macOS 辅助功能、录屏、登录项等）与完整用法见 [用户指南](docs/user-guide.md)。

## 隐私与本地优先

- 数据只保存在本机，不上传剪贴板或密码本内容；常驻端与面板通过匿名管道通信，不监听网络端口。
- **重要（诚实说明）**：桌面版剪贴板历史（SQLite）与密码本 `notes.json` **均未做应用层加密**，为明文保存（密码本目录权限 0700、文件 0600）。请勿在共享账户下保存敏感内容，并妥善保护本机账户与备份。应用会跳过带 transient/concealed 等隐私标记、自动生成或自身回写的内容，但其他应用未加标记的密码文本仍可能被记录。
- 数据位置：macOS `~/Library/Application Support/app.clipnest.mac/`（`clipboard/history.sqlite3`、`notes/notes.json`）；Windows `%APPDATA%/app.clipnest.windows/`（同名子目录）。
- 导出本地数据 / 诊断文件前请确认内容；诊断导出为脱敏版本，但仍建议只发给可信对象。

## 文档

- [用户指南](docs/user-guide.md)：安装、首次授权、核心用法、FAQ 与故障排查
- [开发者指南](docs/developer-guide.md)：架构、仓库布局、构建与测试、CI/发布、版本升级清单
- [发布前验证](docs/pre-release-checks.md) · [Windows 实机验收](docs/windows-gui-acceptance.md)
- [仓库元数据建议](docs/repo-metadata.md)：GitHub 描述、Topics、主页与社交预览的待办清单（供仓库所有者手动应用）

## 截图

> 待补充：以下为占位清单，尚未放入真实截图。请勿用演示数据之外的真实剪贴板/密码内容截图；建议使用虚构内容、浅色与深色各一张主图，PNG、宽度 1600px 左右（Retina 可 2x），放到 `docs/screenshots/` 后把下表替换为图片引用。

| 占位名 | 应截内容 | 建议路径 / 尺寸 |
| --- | --- | --- |
| 悬浮窗-剪贴板 | 快捷键唤出的悬浮窗，剪贴板列表 + 搜索框，含虚构条目 | `docs/screenshots/popup-clipboard.png`，约 1200×900 |
| 主界面-工具箱 | 完整工具箱主界面，侧栏与剪贴板页 | `docs/screenshots/main-window.png`，约 1600×1100 |
| 截图标注 | 框选选区 + 标注工具栏 + 若干标注 | `docs/screenshots/screenshot-annotate.png`，约 1600×1000 |
| 贴图 | 固定到桌面的贴图窗口与悬停工具条 | `docs/screenshots/pin.png`，约 1000×800 |
| 密码本 | 密码本列表与编辑区（全部虚构账号） | `docs/screenshots/notes.png`，约 1600×1100 |
| 系统监控/温控 | 监控页或悬浮窗硬件区（macOS 含温度/风扇） | `docs/screenshots/monitor.png`，约 1600×1100 |
| 压缩与解压 | 压缩包预览、预检提示或进度/取消状态 | `docs/screenshots/archive.png`，约 1600×1100 |

## 参与与反馈

问题与建议请走 [GitHub Issues](https://github.com/chao-a-chao/clipnest/issues)。构建与测试方式见 [开发者指南](docs/developer-guide.md)。

## 许可协议

本项目采用 [PolyForm Noncommercial License 1.0.0](./LICENSE)（源代码可见，非 OSI 开源协议）：

- **允许**：个人学习、研究、测试、娱乐等非商业用途，可修改并按相同条款分发（须保留 [LICENSE](./LICENSE) 与版权声明）。
- **禁止**：任何商业用途。
- **商业授权**：商业使用须事先取得作者书面授权，请通过 [GitHub Issues](https://github.com/chao-a-chao/clipnest/issues) 联系作者。
