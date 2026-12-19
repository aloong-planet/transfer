# iPhone chats

## Question

Target feature: a layout of the iPhone app that can be used with one hand and shows at a glance who sent what.

1. Three tabs at the bottom, 聊天 / 文件 / 设置 (Chats / Files / Settings), replace the settings button at the top and the sheet it opened.
2. A row shows the device, the last message, its time and the number of unread messages, where it showed the operating system and the IP address. A transfer under way and a failed one show in the row.
3. Devices that are online come first, then by the last message. The dot on the icon is green for online; the headings Online and Offline are gone.
4. Adding a computer is the one action at the top right.
5. As in WeChat, a hairline parts two rows, starting where the text starts. The icon shows what the device is: its system's mark for a computer, its shape for a phone or a tablet.

## Structure basis

The user chose three tabs at the bottom. The sheet for adding a computer and the empty state keep the app's structure.

## Demo scaffolding

Not part of the design, do not implement:

- Phone: with devices / just installed.

## Open choices

1. Device icons: by system (recommended, on this page) or by shape. Candidates page: candidates-chats.html.
