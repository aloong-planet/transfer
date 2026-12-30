# Specs

Each spec is the current requirement picture of one feature, for people changing that part of the product: what the feature does in the current version, the boundaries it has worked through, and what it explicitly does not do.

| Spec | In one line |
|---|---|
| [main-window.md](main-window.md) | What closing the main window does on macOS and on Windows, and how it is opened again |
| [settings.md](settings.md) | The Settings dialog: its groups of rows, that a change takes effect at once, and what closes it |
| [discovery.md](discovery.md) | 设备发现的需求全景:报文自我过滤/网卡选择/端口/设备生命周期/信任回应/网络环境限度六组边界,含「再加一条发现通道无济于事」的死路 |
| [device-alias.md](device-alias.md) | A custom name for a discovered device: set, clear and show it, and keep it by device identity |
| [transfer-chat.md](transfer-chat.md) | 传输与聊天的需求全景:协商/传输/落盘/失败分类/文本/速度与耗时/表结构演进/持久化/图片菜单与复制九组边界穷举、明确不做的与已知缺口 |
| [unread.md](unread.md) | The unread-message alerts: the Dock badge or taskbar flash, and the per-conversation count in the device list |
| [screenshot.md](screenshot.md) | Capturing a region of the screen with a global shortcut, annotating it, and sending, copying or saving it; the macOS screen-recording permission |
| [receive-dir.md](receive-dir.md) | 接收文件夹可由用户选定:选择/恢复默认/失效退回/告知/路径展示七组边界,含沙盒容器路径的展示与 App Store 2.4.5(i) |
| [theme.md](theme.md) | The theme preference: follow the system, light or dark |
| [language.md](language.md) | The interface-language preference (follow the system, Chinese or English), the application menu included, and the system's region format for dates and times |
| [landing-page-deploy.md](landing-page-deploy.md) | 落地页一份代码两处部署:备案号的注入与渲染边界、与下载/统计的回归点、部署约束 |
| [mac-distribution.md](mac-distribution.md) | macOS Developer ID / DMG distribution: which builds are signed and notarized, the two entry commands and the in-build notarization hook, the CI tiers, the no-certificate failure and the release gate; and what a release of both platforms carries, which tags make one, and its publication in one step |
| [app-update.md](app-update.md) | Automatic app updates from GitHub Releases: the checks and the switch, the button at the top of the sidebar, installing on a click or on quit, the channels, and what each edition installs |
| [electron-security.md](electron-security.md) | The Electron security baseline: only Transfer's own pages in every window, IPC answered only for them, minimal permissions, sandboxed renderers, quarantined received files on macOS, another device's images decoded apart from the windows, under limits, and the checklist's ledger |
| [ios-client.md](ios-client.md) | The iPhone app: finding computers, sending texts, photos and files, receiving them and finding them again, and what iOS does not allow |

## Invariants

- **一个功能模块一篇**,现行描述、就地改写;不记变更史,功能移除即删文件。既有功能的增量开发是改写既有 spec,不新开文件。
- A spec states its feature's user-visible behaviour as well as its enumerated boundaries; no other document describes that behaviour (ADR-0017).
- **不写代码内部的东西**:只在代码里用的类型、函数、变量、模块、文件路径、行号、CSS 类名与代码片段,以及线程与进程、缓存、数据结构、样式的实现机制,都不写;用户、外部系统或持久化数据看得到的名字——持久化的文件名、键名与字段名,对外接口,用户会设置的命令行参数与环境变量——照写,写成契约本身。
- 够 ADR 三门槛的决策落 [ADR](../adr/) 后,spec 改为引用编号。
