# ClipNest · Local Desktop Toolbox

[简体中文](README.md) | English

ClipNest is a local-first desktop toolbox for macOS and Windows. It brings clipboard history, a local password book, screenshots with annotation, archive compression/extraction, and system monitoring together in a single menu-bar/tray app. No sign-in and no self-hosted server required; it only reaches the network when you manually check for updates or open external links.

## Features

- **Clipboard history**: Press `Option+V` (macOS) or `Ctrl+Alt+Space` (Windows) to open a floating window. Search, categorize, pin, and copy again. History is capped by item count and size; copying the same item again only moves it to the top instead of adding a new entry.
- **Local password book**: Note-style storage for accounts and passwords. Click an entry to fill it into the current window; filled values carry a privacy flag and do not enter clipboard history.
- **Screenshots, annotation, and pinning**: Press `⇧⌘A` (macOS) or `Ctrl+Alt+A` (Windows) to select a region and annotate in place. Copy it, save as PNG, or pin it to the desktop; the shortcut can be changed in Settings.
- **Compression and extraction**: Preview entries, extract archives, and compress folders into ZIP. A safety pre-check runs before extraction, and long tasks can be cancelled. Also includes offline tools such as hashing, Base64, JSON, timestamps, and random passwords.
- **System monitor**: CPU, memory, network throughput, and boot volume space. On macOS it additionally shows temperatures and fan speeds and can switch thermal control policies (depending on model support); the last applied policy is remembered and restored after restarts or updates, and forgotten when handed back to the system.
- **Updates and diagnostics**: Manually check for updates inside the app, and export redacted diagnostic information for bug reports.

## Download

Click the link for your platform. Links always point to the latest release:

| Platform | Download | Notes |
| --- | --- | --- |
| **macOS 13+** (Apple silicon / Intel) | [ClipNest-macos.dmg](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.dmg) | Recommended. Drag ClipNest into Applications after opening. Self-signed and not notarized by Apple, so right-click → Open the first time |
| macOS 13+ (archive) | [ClipNest-macos.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-macos.zip) | Unzip to get ClipNest.app |
| **Windows x64** | [ClipNest-windows-x64-setup.exe](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-windows-x64-setup.exe) | NSIS installer; installs to the current user directory by default |
| Offline web build | [ClipNest-web.zip](https://github.com/chao-a-chao/clipnest/releases/latest/download/ClipNest-web.zip) | Unzip and open `index.html`. Demo only — do not enter real credentials |

Older versions and checksums are on [GitHub Releases](https://github.com/chao-a-chao/clipnest/releases).

See the [User Guide](docs/user-guide.md) for installation, first-time permissions, and full usage (in Chinese).

## Privacy

All data stays on your machine. Clipboard contents and password-book entries are never uploaded.

> **Note**: Clipboard history and the password book are currently stored in plain text, without application-layer encryption, in the local app data directory. Do not store sensitive content under shared accounts, and protect your local account and backups. Password text copied by other apps without a privacy flag may still be recorded in clipboard history.

The old web demo is independent of the desktop app. Demo data is not included in desktop packages, so never enter real credentials in the web demo.

## Docs and feedback

- [User Guide](docs/user-guide.md): installation, first-time permissions, core usage, and FAQ (in Chinese)
- [Developer Guide](docs/developer-guide.md): architecture, build and test, CI/release (in Chinese)
- Questions and suggestions: [GitHub Issues](https://github.com/chao-a-chao/clipnest/issues)

## License

[PolyForm Noncommercial License 1.0.0](./LICENSE): noncommercial use is permitted; commercial use requires prior written permission from the author.
