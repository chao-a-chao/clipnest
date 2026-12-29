# ClipNest · 本地桌面工具箱

简体中文 | [English](README.en.md)

ClipNest 是面向 macOS 与 Windows 的本地优先桌面工具箱，把剪贴板历史、本机密码本、截图与标注、压缩与解压、系统监控收进一个常驻菜单栏/托盘应用。无需登录、无需自建服务器；只有手动检查更新或打开外部链接时才访问网络。

## 功能

- **剪贴板历史**：`Option+V`（macOS）/ `Ctrl+Alt+Space`（Windows）唤出悬浮窗，搜索、分类、固定、再次复制；有条数与容量上限，重复复制只置顶不新增。
- **本机密码本**：备忘录式记录账号与密码，点击条目回填到当前窗口；回填内容带隐私标记，不进入剪贴板历史。
- **截图、标注与贴图**：`⇧⌘A`（macOS）/ `Ctrl+Alt+A`（Windows）框选截图并就地标注，可复制、保存 PNG 或固定到桌面；快捷键可在设置中修改。
- **压缩与解压**：预览条目、解压、文件夹压缩为 ZIP，解压前有安全预检，长任务可取消；另含哈希、Base64、JSON、时间戳、随机密码等离线工具。
- **系统监控**：CPU、内存、网络速率与启动卷空间；macOS 额外显示温度与风扇转速，并可切换温控策略（视机型支持而定），成功应用的策略会被记住并在重启或更新后自动恢复，交还系统即清除。
- **更新与诊断**：应用内手动检查更新；可导出脱敏诊断信息用于反馈问题。

## 下载

按你的平台点下面链接下载，链接永远指向最新版本：

| 平台 | 下载 | 说明 |
| --- | --- | --- |
| **macOS 13+**（Apple 芯片 / Intel） | [ClipNest-macos.dmg](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.dmg) | 推荐；打开后把 ClipNest 拖入「应用程序」。自签名、未做 Apple 公证，首次打开请右键 → 打开 |
| macOS 13+（压缩包） | [ClipNest-macos.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.zip) | 解压得到 ClipNest.app |
| **Windows x64** | [ClipNest-windows-x64-setup.exe](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-windows-x64-setup.exe) | NSIS 安装程序，默认安装到当前用户目录 |
| 离线网页版 | [ClipNest-web.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-web.zip) | 解压后打开 `index.html`，仅为演示，请勿输入真实凭据 |

历史版本与校验和见 [GitHub Releases](https://github.com/chao-a-chao/clipnest/releases)。

安装、首次授权与完整用法见 [用户指南](docs/user-guide.md)。

## 隐私

数据只保存在本机，不上传剪贴板或密码本内容。

> **注意**：剪贴板历史与密码本目前均未做应用层加密，为明文保存在本机应用数据目录。请勿在共享账户下保存敏感内容，并妥善保护本机账户与备份。未带隐私标记的密码文本仍可能被剪贴板历史记录。

旧网页演示与桌面版相互独立，演示数据不会打入桌面安装包，请勿在网页演示中输入真实凭据。

## 文档与反馈

- [用户指南](docs/user-guide.md)：安装、首次授权、核心用法与 FAQ
- [开发者指南](docs/developer-guide.md)：架构、构建与测试、CI/发布
- 问题与建议：[GitHub Issues](https://github.com/chao-a-chao/clipnest/issues)

## 许可

[PolyForm Noncommercial License 1.0.0](./LICENSE)：允许非商业用途，商业使用须事先取得作者书面授权。
