# 传输与聊天(transfer-chat)

> 关联决策:[ADR-0003](../adr/0003-chat-persistence-node-sqlite.md)(聊天持久化)、
> [ADR-0004](../adr/0004-https-self-signed-tofu.md)(TOFU pinning)、
> [ADR-0020](../adr/0020-upload-idle-timeout-not-total.md)(超时改空闲语义)
> [ADR-0028](../adr/0028-resume-transfers-by-receiver-offset.md) (resuming an interrupted transfer)
> [ADR-0029](../adr/0029-texts-and-attachments-in-separate-lanes.md) (texts and attachments in two lanes)

## Problem

局域网里传个文件常要绕道 U 盘或网盘,传一段文本更是没有轻量通道——微信/邮件既要账号又压缩画质,AirDrop 只覆盖苹果生态。用户要的是:两台机器在同一个 Wi-Fi 下,像发消息一样把东西递过去。

约束来自使用场景本身:**没有服务器、没有账号**,两端地位对等;网络随时可能变(换 Wi-Fi、睡眠唤醒、对方退出);用户不愿为一次传输做任何配置。

## Solution

把文本与文件**统一为聊天气泡流**:选中设备即进入会话,发文本、发文件、发截图都是往流里加一条消息,记录本地持久化。传输走 LocalSend v2 协议直连对端(HTTPS + 指纹 TOFU,见 ADR-0004),文本被编码成一种特殊的"文件"随协商请求一起送达,不占用传输通道。

三个取舍决定了后面所有的边界:

1. **接收要用户确认**,而确认是异步的(用户可能几分钟后才点)。于是协商请求要在服务端**挂起**等确认,两端超时必须满足序关系,否则发送方会在用户点之前就断开。
2. **同一时刻只接受一个传输会话**。并发会话会让"谁的 token、谁的进度"变得难以推理,而局域网场景里并发传输的收益很低。
3. **超时一律是空闲语义,不是总时长**(ADR-0020)。判据是"还有没有字节在动",不是"传了多久"——否则文件一大就必然超时。

## User stories

- 作为发送方,我选中一台设备,拖进去几个文件,能看到每个文件各自的进度,并在对方拒绝或出错时知道**具体是什么原因**,而不是笼统的"失败"。
- 作为发送方,我发一段文字,对方立刻看到,不需要他点任何确认(长正文见 section E)。
- 作为接收方,我在聊天流里看到"对方要发 X 给你",我点接收或拒绝;我可以只接受其中几个。
- 作为接收方,我打开自动接收后,不超过阈值的文件不再打扰我。
- 作为任一方,我关掉 app 再打开,聊天记录还在。
- 作为任一方,我传一个很大的文件,只要网络没断,它就应该传完——慢只是慢。

### transfer-chat::US-001 Copy a chat image to paste it elsewhere

As either party, I right-click an image in the conversation — one I received or one I sent — or press and hold it, and copy it, so I can paste it into another app without saving it to a file first.

- transfer-chat::US-001/AC-01: Right-clicking an image message's thumbnail, received or sent, or the image in the full-size view, opens a menu whose items are, in this order: 复制图片 / 保存图片 / 用系统程序打开 (Copy Image / Save Image / Open with System App).
- transfer-chat::US-001/AC-02: Choosing 复制图片 closes the menu and puts the image on the system clipboard as image pixels only, with no file reference; pasting into an app that accepts images inserts the image.
- transfer-chat::US-001/AC-03: Copying shows no feedback, on success or on failure: the menu closes and nothing else appears.
- transfer-chat::US-001/AC-04: When the original file can no longer be read or decoded at the moment of copying (deleted, moved, or replaced by something undecodable after its thumbnail appeared), the clipboard keeps its previous content untouched.
- transfer-chat::US-001/AC-05: A JPEG whose EXIF orientation is one of the seven non-default values is copied rotated and/or mirrored as that value specifies, so it matches the full-size view; a JPEG with no orientation, the default one, an unrecognised value or unreadable EXIF, and every PNG, is copied as its pixels are stored.
- transfer-chat::US-001/AC-06: Holding the main mouse button or a pen still for 0.5 seconds on either image opens the same menu, at the pointer. Moving more than 5 px before that opens none. Letting go leaves the menu open and does not open or close the full-size view.

### transfer-chat::US-002 Copy a text message with one click

As either party on the desktop, I copy a text message, one I received or one I sent, with one click, so I can paste its text elsewhere without selecting it first.

- transfer-chat::US-002/AC-01: While the pointer is over a text message, received or sent, whatever its status, a copy button shows at the end of its bubble's line of status and time: the Lucide `copy` icon, with the tooltip 复制 / Copy. When the pointer leaves the message the button is hidden.
- transfer-chat::US-002/AC-02: Tab reaches the button of each text message, and the button shows while it has keyboard focus; Enter or Space then copies as a click does.
- transfer-chat::US-002/AC-03: The button keeps its place while it is hidden: a text message's bubble is as wide with the button showing as without it.
- transfer-chat::US-002/AC-04: A click puts the message's whole text on the system clipboard as plain text, as the bubble shows it, line breaks included.
- transfer-chat::US-002/AC-05: After a click the icon turns into the Lucide `check` icon for 1.5 seconds, then back into `copy`. A click meanwhile copies again and starts the 1.5 seconds again.

## Functional Requirements

### transfer-chat::REQ-001 Thumbnails follow the EXIF orientation

- transfer-chat::REQ-001/AC-01: A JPEG with a non-default EXIF orientation shows its thumbnail in the orientation the full-size view shows, sized by the same rule as every other thumbnail (group I, upright portraits) — a photo turned upright by a quarter turn is not narrower than one that is not. The thumbnail of a PNG keeps the orientation its pixels are stored in; the other formats are in transfer-chat::REQ-019/AC-06.
- transfer-chat::REQ-001/AC-02: A thumbnail is produced each time its message is displayed and is never stored, so transfer-chat::REQ-001/AC-01 holds for every message, however long ago it was received.

### transfer-chat::REQ-002 The image menu stays inside the window

- transfer-chat::REQ-002/AC-01: When the menu, opened at the pointer, would cross the window's right edge it opens to the left of the pointer instead; when it would cross the bottom edge it opens above the pointer.
- transfer-chat::REQ-002/AC-02: Wherever the pointer is, the whole menu stays inside the window with a 4px margin, at its full width (no item wrapped or narrowed).

### transfer-chat::REQ-003 Thumbnail tooltip (direct acceptance)

The thumbnail's tooltip reads 点击查看原图 · 右键或长按可复制、保存 / Click to view · Right-click or press and hold to copy or save.

### transfer-chat::REQ-004 The stream follows the newest message

- transfer-chat::REQ-004/AC-01: The view is at the bottom when the end of the message stream is within 24 px of the bottom edge of the view; a stream that fits the view is at the bottom.
- transfer-chat::REQ-004/AC-02: A message sent from this device, text, file or image, scrolls the stream to the bottom at once, wherever the view was.
- transfer-chat::REQ-004/AC-03: A message received while the view is at the bottom scrolls the stream to the bottom; one received while the view is not at the bottom leaves the view where it is.
- transfer-chat::REQ-004/AC-04: While the view is not at the bottom, a round button with a down-pointing chevron and the tooltip 跳到最新 / Jump to latest floats at the bottom right of the stream, and clicking it scrolls to the bottom. At the bottom the button is not shown.
- transfer-chat::REQ-004/AC-05: The button carries a dot after a message was received while the view was not at the bottom. The dot goes when the view reaches the bottom, when the button is clicked, or when a sent message scrolls the stream.

### transfer-chat::REQ-005 Connect timeout

- transfer-chat::REQ-005/AC-01: Connecting to the peer, the TCP connection and the TLS handshake together, must be complete within 10 seconds. When it is not, the send fails with the label 连接超时 / Connection timed out (section D).
- transfer-chat::REQ-005/AC-02: The 10 seconds start when the connection is started, which for files is after the digest has been calculated, and they end with the handshake: the upload that follows is bounded only by the idle timeouts (ADR-0020).

### transfer-chat::REQ-006 Showing a finished file in its folder

- transfer-chat::REQ-006/AC-01: A file message that has been received or delivered, and whose file is stored, has a text button 打开所在文件夹 / Show in Folder that shows the file, selected, in the system's file manager. A message whose file is an image (png, jpg, jpeg, gif, webp, bmp, heic or svg) has the button only when its thumbnail cannot be shown. A file that is pending, failed, rejected or expired has none, except as transfer-chat::REQ-006/AC-03 says.
- transfer-chat::REQ-006/AC-02: Every received file listed on the 已接收文件 / Received Files page has the same button.
- transfer-chat::REQ-006/AC-03: A message whose file the app wrote from a text sent as a file (section E) has the button of transfer-chat::REQ-006/AC-01 also when it failed, was rejected or expired, as long as that file is still in the app's own data folder.

### transfer-chat::REQ-007 The message input takes screenshots, and pasted files and images

- transfer-chat::REQ-007/AC-01: The message input bar has a screenshot button, an icon to the left of the attach button with the tooltip 截图 / Screenshot. It hides the main window and starts a capture ([screenshot::REQ-002/AC-01](screenshot.md)).
- transfer-chat::REQ-007/AC-02: Pasting into the message input while the clipboard holds one or more images, and no file copied in the file manager, sends each of them at once to the chat that is open, with no preview and no confirmation, as a file named 图片_ (Chinese interface) or image_ (English interface), followed by a time stamp and a random suffix, ending in .png. Text on the same clipboard is not pasted. A clipboard with neither pastes as in any text field.
- transfer-chat::REQ-007/AC-03: Pasting into the message input while the clipboard holds files copied in the file manager sends those files at once to the chat that is open, with no confirmation, under their own names, as if they had been dropped into it. Neither their names nor anything else on the clipboard is pasted. An image file copied this way is sent as the file it is.

### transfer-chat::REQ-008 Asking and auto-accept

- transfer-chat::REQ-008/AC-01: With auto-accept off, which is the default, every file of a request waits in the chat as a bubble with the buttons 接收 / Accept and 拒绝 / Decline.
- transfer-chat::REQ-008/AC-02: With auto-accept on, a request is received without asking when each of its files is no larger than the size limit, which is 100 MB (100 × 1024 × 1024 bytes) until changed. One file over the limit makes the whole request wait for the user.
- transfer-chat::REQ-008/AC-03: Settings has the switch 自动接收文件 / Auto-accept files, hint 文本消息始终自动接收 / Text messages are always accepted, and the number input 自动接收文件大小上限 / Auto-accept file size limit, in MB, greyed out while the switch is off. The limit applies when its field is left, on Enter, or when Settings closes; a negative number counts as 0, and an empty field keeps the limit in force.
- transfer-chat::REQ-008/AC-04: The settings are stored in `settings.json` as `autoAccept`, with `enabled` and `maxBytes` (in bytes).
- transfer-chat::REQ-008/AC-05: On the desktop and on the iPhone alike, the receiver fails a not yet received file sent with more bytes than the size its request stated, with 文件校验失败 / File verification failed, as soon as this shows. It keeps none of it, answers 500, and reads and drops what still arrives, cutting the upload off after 2 s.

### transfer-chat::REQ-009 No cap on file size, nor on count beyond the request's limits

- transfer-chat::REQ-009/AC-01: No limit applies to the size of a file, nor to the number of files in a request beyond the limits on the request itself ([discovery::REQ-005/AC-01, discovery::REQ-006/AC-05](discovery.md)). What bounds a transfer is the free disk space of the receiver, not the speed of the network.

### transfer-chat::REQ-010 The empty chat area's icon follows whether a device has been found

- transfer-chat::REQ-010/AC-01: With no conversation selected and no device in the sidebar's list, the chat area shows the Lucide `radar` icon above the text 正在搜索局域网设备… / Searching for devices on the LAN….
- transfer-chat::REQ-010/AC-02: With no conversation selected and at least one device in the sidebar's list, online or offline, the chat area shows the Lucide `message-circle` icon above the text 选择左侧设备开始聊天 / Select a device on the left to start chatting.
- transfer-chat::REQ-010/AC-03: The icon is 40 px square with a 2 px stroke, centred above the text, in the same muted colour as the text. The icon and the text always change together.

### transfer-chat::REQ-011 A file's icon follows its extension

- transfer-chat::REQ-011/AC-01: A file's icon is chosen by the extension of its file name, whatever the case, from the table below. An extension not in the table gets the plain `file` icon. A name with no extension (no dot) also gets the plain `file` icon, even when the whole name equals an extension in the table.
- transfer-chat::REQ-011/AC-02: PDF files and document files show the same icon.
- transfer-chat::REQ-011/AC-03: The icon is 17 px, in the accent colour, in a rounded 30 px square. The square has the own-wash tint in a file bubble sent from this device and the accent-soft tint everywhere else: in a file bubble from the other party, in every row of the 已接收文件 / Received Files page, and in the file row an image falls back to when its thumbnail cannot be shown.

| Category | Extensions | Lucide icon |
|---|---|---|
| Image | those of transfer-chat::REQ-006/AC-01 | `file-image` |
| Video | mp4, mov, avi, mkv, webm | `file-video-camera` |
| Audio | mp3, wav, flac, aac, m4a | `file-music` |
| PDF | pdf | `file-text` |
| Archive | zip, rar, 7z, tar, gz, dmg, pkg, exe, msi | `file-archive` |
| Document | doc, docx, txt, md, rtf | `file-text` |
| Spreadsheet | xls, xlsx, csv | `file-spreadsheet` |

### transfer-chat::REQ-012 A broken transfer waits for its connection

Between two Transfer apps that both resume transfers (transfer-chat::REQ-015), on the desktop and on the iPhone alike:

- transfer-chat::REQ-012/AC-01: When the connection of a file transfer breaks before every accepted file has arrived, the transfer does not fail. Each side, once its idle timeout (ADR-0020) expires or its connection fails, shows every file not yet received with its progress bar where it stopped and 等待连接… / Waiting for connection… in place of the speed. Files already received stay received.
- transfer-chat::REQ-012/AC-02: A waiting file continues by itself as soon as the two apps reach each other again, without asking the receiver again, from the bytes the receiver holds; its progress bar goes on from there.
- transfer-chat::REQ-012/AC-03: The sender may come back from another address on the LAN: a waiting file continues as long as the sender presents that file's token. A file in progress keeps the rule that the token and the address must both match (section B).
- transfer-chat::REQ-012/AC-04: A waiting transfer does not keep the receiver busy: a request from another device meanwhile is asked or accepted as usual. When the waiting transfer could continue while the receiver is busy with another request (section A), it goes on waiting until that one is over.
- transfer-chat::REQ-012/AC-05: A file waits for at most 24 hours from when it stopped. Then it fails on both sides with 传输中断 / Transfer interrupted.
- transfer-chat::REQ-012/AC-06: Only a waiting file has the text button 取消 / Cancel, on both sides; pressing it ends that file as 已取消 / Cancelled, and the receiver deletes the bytes it holds. The other side shows the file as 已取消 / Cancelled once the two apps reach each other again; until then it goes on waiting. The one other file with that button is the iPhone's, in [ios-client::REQ-002/AC-12](ios-client.md).
- transfer-chat::REQ-012/AC-07: When an app is closed, its waiting files and the files it was transferring show as failed with 传输中断 / Transfer interrupted at its next start. The other side goes on waiting: a sender until it reaches the receiver again and finds the transfer gone, when it shows 传输中断 / Transfer interrupted; a receiver until a resend takes the file over (transfer-chat::REQ-014/AC-05); either at most for the 24 hours of transfer-chat::REQ-012/AC-05.
- transfer-chat::REQ-012/AC-08: The receiver keeps knowing every file of a transfer that arrived whole until 24 hours have passed since no file of the transfer was left to receive, or, when the transfer had stopped and no byte of it arrived after its last stop, since that stop; this holds after a restart of the receiver too. A sender asking about such a file within that time is answered that it arrived, and the sender then shows it as delivered (transfer-chat::REQ-018/AC-01). When no file of the transfer is left to receive, the answer comes also while the receiver is busy with another request; when one is, the question continues the waiting transfer, so transfer-chat::REQ-012/AC-04 applies.

### transfer-chat::REQ-013 The receiver keeps a partial file

- transfer-chat::REQ-013/AC-01: The bytes of a file that stopped before it was complete, whether waiting or failed, are kept for 24 hours from when the transfer stopped, then deleted, also when the app was not running at that moment (at its next start). On the desktop they stay in the folder the file was being received into, under a temporary name ending in `.part`; on the iPhone they are in the app's own data and not in the app's folder in the Files app.
- transfer-chat::REQ-013/AC-02: The kept bytes are deleted at once when the file is cancelled (transfer-chat::REQ-012/AC-06), and when the completed file's SHA-256 differs from the sender's, which fails it as in section C.
- transfer-chat::REQ-013/AC-03: A resumed file is completed in the folder its kept bytes are in, even if the receive folder was changed meanwhile; later files go to the receive folder in force. So does the file itself, from zero, if those bytes are gone or, for a waiting file, cut short.

### transfer-chat::REQ-014 Resending a failed message

- transfer-chat::REQ-014/AC-01: On the desktop a sent message that failed, text or file, has the text button 重新发送 / Resend. A declined message has none.
- transfer-chat::REQ-014/AC-02: Pressing it removes the failed message and sends its text, or its file only, again to the same device as a new message at the bottom of the conversation, after the sends to that device already queued in its lane (transfer-chat::REQ-016/AC-01).
- transfer-chat::REQ-014/AC-03: The resend is asked or accepted without asking as any send is (transfer-chat::REQ-008).
- transfer-chat::REQ-014/AC-04: A resent file continues from the bytes the receiver still holds for it (transfer-chat::REQ-013) when its size and SHA-256 are what they were; otherwise it starts from zero. This holds for 重新发送 / Send again on the iPhone too ([ios-client::REQ-002/AC-05](ios-client.md)).
- transfer-chat::REQ-014/AC-05: When the receiver still shows that file's earlier transfer as waiting, that message is removed once the resend takes over its bytes, and only the new message remains.
- transfer-chat::REQ-014/AC-06: Dropping, pasting or choosing the same file again is a new send and starts from zero.

### transfer-chat::REQ-015 Resuming needs both ends to be Transfer (direct acceptance)

transfer-chat::REQ-012, transfer-chat::REQ-013, transfer-chat::REQ-014/AC-04 and transfer-chat::REQ-014/AC-05 apply only when both ends answer the resume extension (ADR-0028). With a peer that does not, such as another LocalSend app, a file whose connection breaks fails once the idle timeout expires and its temporary file is deleted, and a resend starts from zero.

### transfer-chat::REQ-016 Texts and attachments go in two lanes

On the desktop and on the iPhone alike ([ios-client::REQ-002/AC-04](ios-client.md)):

- transfer-chat::REQ-016/AC-01: Sends from this device to one device go in two lanes: the text lane for text messages, and the attachment lane for everything sent as files, images, screenshots and pasted images included, and a text sent as a file (section E). Within a lane the sends to that device go out one after another in the order they were made. The two lanes do not wait for each other, so a text sent after an attachment can reach the receiver before it.
- transfer-chat::REQ-016/AC-02: A waiting file (transfer-chat::REQ-012) does not hold its device's attachment lane: the next attachment to that device goes out at once.
- transfer-chat::REQ-016/AC-03: The receiver takes a text message whatever its single session is doing: while it asks the user about a request, and while it receives files, from the same device or another. A request awaiting the user's answer stays as it was when a text arrives, also one from the text's own device.
- transfer-chat::REQ-016/AC-04: When a receiver refuses a text message as busy while an attachment send from this device to it is being asked about or transferred, the text is sent again by itself once that send is over: delivered, failed, declined, expired or waiting. With no such send in progress, busy fails the text (section D).
- transfer-chat::REQ-016/AC-05: Transfer states in its device info that it takes texts alongside files. Toward a receiver whose last device info did not state it, a text waits while an attachment send from this device to that receiver awaits the receiver's answer; once that send is transferring, transfer-chat::REQ-016/AC-04 applies.

### transfer-chat::REQ-017 A sent file says it is preparing until its request goes out

On the desktop and on the iPhone alike:

- transfer-chat::REQ-017/AC-01: A sent file shows 准备中… / Preparing… in place of 发送中 / Sending until the sending app has read every file of its send to compute its SHA-256 and the request goes to the receiver; from then on it shows 发送中 / Sending until its own transfer ends (transfer-chat::REQ-018/AC-01). On the iPhone a file also shows 准备中… / Preparing… while it waits in the attachment lane (transfer-chat::REQ-016/AC-01); on the desktop such a file is not in the conversation yet.
- transfer-chat::REQ-017/AC-02: A file of the send that cannot be read stops showing 准备中… / Preparing… and fails as section D's local-file row says.

### transfer-chat::REQ-018 Each file of a send ends on its own

On the desktop and on the iPhone alike, with every receiver:

- transfer-chat::REQ-018/AC-01: A sent file shows how it ended as soon as its own upload ends, while the other files of its send go on: delivered once the receiver has taken it whole, failed with its reason (section D), or waiting (transfer-chat::REQ-012/AC-01). A delivered file stays delivered whatever happens to the other files of its send. On the desktop every delivered file shows 已送达 / Delivered; on the iPhone the words stand only where [ios-client::REQ-002/AC-05](ios-client.md) puts them.
- transfer-chat::REQ-018/AC-02: With a receiver that does not resume (transfer-chat::REQ-015), a file that fails neither stops nor fails the other files of its send: they go on, and each ends as transfer-chat::REQ-018/AC-01 says, except as in transfer-chat::REQ-018/AC-05.
- transfer-chat::REQ-018/AC-03: A file of the send that the receiver did not accept shows 被拒绝 / Declined as soon as the receiver answers.
- transfer-chat::REQ-018/AC-04: The desktop uploads at most 10 files of a send at a time, the iPhone 4, each over a connection of its own; as one arrives, the next goes over the same connection. Waiting files that continue (transfer-chat::REQ-012/AC-02) go the same way.
- transfer-chat::REQ-018/AC-05: Once 10 uploads of a send in a row, on the iPhone 4, have ended because their connection broke, its files not started yet end like them, without a try of their own: waiting, or failed where transfer-chat::REQ-015 applies.
- transfer-chat::REQ-018/AC-06: A file whose upload starts when the receiver already waits for its transfer to go on, and answers 403, waits too (transfer-chat::REQ-012/AC-02).

### transfer-chat::REQ-019 Which images the desktop shows, and what the others offer

An image here is a file message that has been received or delivered, whose file is stored and has an extension of transfer-chat::REQ-006/AC-01.

- transfer-chat::REQ-019/AC-01: An image that is a PNG, a JPEG, a GIF, a WebP, a BMP or an SVG shows its thumbnail, with the full-size view and the menu of transfer-chat::US-001. Which of them a file is follows from its content and not from its extension, except that an SVG is told by the extension `.svg`.
- transfer-chat::REQ-019/AC-02: On macOS a HEIC shows the same way. On other systems it cannot be decoded.
- transfer-chat::REQ-019/AC-03: Of an animated image the thumbnail is the first frame, standing still, and 复制图片 / Copy Image copies that frame. The full-size view plays the animation. An animated SVG or HEIC, or an animation of more pixels than [electron-security::CON-007/AC-05](electron-security.md) says, stands still there too.
- transfer-chat::REQ-019/AC-04: An image that cannot be read or decoded, or whose thumbnail goes over a limit of [electron-security::CON-007](electron-security.md), shows its file row, the icon, the name and the size, and below it the text buttons 打开 / Open, 复制文件 / Copy File and 打开所在文件夹 / Show in Folder. Open hands the file to the system, which opens it in its app for such files. Right-clicking the icon, the name or the size, or holding it as in transfer-chat::US-001/AC-06, opens the menu of transfer-chat::US-001/AC-01 with 复制文件 / Copy File in place of 复制图片 / Copy Image.
- transfer-chat::REQ-019/AC-05: 复制文件 / Copy File puts the file itself on the system clipboard, as copying it in Finder or Explorer does: pasting into a folder, or into an app that takes files, gives the file under its own name. After a click on the button, its label reads 已复制 / Copied for 1.5 seconds from when the file is on the clipboard; the menu gives no feedback. When that fails, the label does not change; when it fails because the file is gone, the clipboard also keeps its content.
- transfer-chat::REQ-019/AC-06: A HEIC is turned upright by the orientation stored in it. The pixels of a GIF, a WebP, a BMP or an SVG are not turned, also when a WebP carries an EXIF orientation. The thumbnail, the full-size view and a copy agree in this, and all three keep the image's transparency (a copy as group I says). A copy and the full-size view have the image's own size, except as electron-security::CON-007/AC-05 and electron-security::CON-007/AC-06 say and that an SVG longer than 8192 px on a side is at most 8192 px long on that side. An SVG whose `width` and `height` name no size has the size of its `viewBox`; when that is smaller than 300 by 150 px, it is enlarged until it is 300 px wide or 150 px high. Without a `viewBox` it is 300 by 150 px.

### transfer-chat::REQ-020 How much of the chats the window holds

On the desktop:

- transfer-chat::REQ-020/AC-01: The stream shows the newest messages of a chat, as many as come to no more than 200 messages and 200,000 characters of texts and file names, in UTF-16 code units, and always the newest one. When the user scrolls up to within a view's height of the first, as many earlier ones again are added above it, and what the user sees stays in its place. This ends at 2,000 messages or 2,000,000 characters, counted from the newest. At the bottom (transfer-chat::REQ-004/AC-01) only the newest are left again.
- transfer-chat::REQ-020/AC-02: Of all chats together, the window holds 2,000 messages, and drops any only when there are 200 more. A message that is pending, being transferred or waiting is not counted and never dropped. The oldest of the longest chats go first. What the window drops stays stored.
- transfer-chat::REQ-020/AC-03: Of messages that arrive or change, the first is shown at once and those that follow together, at most every 0.1 seconds. The window goes on answering the user while thousands arrive, and with any text section E allows, one with no place to break a line included.
- transfer-chat::REQ-020/AC-04: A window that opens takes only the newest 200 messages of all chats together from the store; scrolling up (transfer-chat::REQ-020/AC-01) reads no older ones from it.

## 失败模式与边界穷举

标注约定:**〔测〕**=有自动化用例驱动;**〔门〕**=由门禁/护栏守住;**〔缺〕**=已知未覆盖,理由见「已知缺口」;**〔人工〕**=manual check with a reviewable record (screenshot or measurement).

### A. 会话协商

| 边界 | 期望行为 | 覆盖 |
|---|---|---|
| 首个协商请求到达 | 创建挂起会话,在聊天流里问用户,占用单会话锁 | 〔测〕 |
| 会话占用期间,**别的设备**再来发文件 | 返回 busy(409),不打断进行中的会话 | 〔测〕 |
| 会话占用期间,**同一设备同一身份**重试文件请求 | 覆盖旧的挂起会话,不返回 409;同一设备发来的文本不算重试(transfer-chat::REQ-016/AC-03) | 〔测〕 |
| The request such a retry replaced | Its files show 已过期 / Expired at once, without 接收 / Accept and 拒绝 / Decline, on the desktop and on the iPhone alike; the new request is asked about | 〔测〕 |
| 用户全部接受 | 为每个文件各发一个 token,进入传输态 | 〔测〕 |
| 用户**部分**接受 | 只为被接受的文件发 token;待收集合 = 拿到 token 的那批,**不是**请求列表全集 | 〔测〕 |
| 用户拒绝 | 403,立即清理会话 | 〔测〕 |
| 用户始终不点 | 确认窗口到期自动拒绝并清理 | 〔测〕 |
| 用户点了接受,但发送方**此前已超时断开** | 推进会话之前先预检连接是否已断;已断则回滚会话、不占用单会话锁。**不能靠"往断开的连接写会失败"来发现**——那是个 no-op,不抛错 | 〔测〕 |
| A transfer rolled back because its sender had disconnected before the user accepted | Each file the user accepted fails at once with 传输中断 / Transfer interrupted; a file the user declined stays declined | 〔测〕 |
| 收到的是文本消息 | 不占用单会话锁:直接入流显示,回 204,不进入传输态;会话占用期间同样如此(transfer-chat::REQ-016/AC-03) | 〔测〕 |
| 对同一条请求重复回应 | 静默忽略,不二次改状态 | 〔测〕 |
| 回应一个不存在的请求 | no-op | 〔测〕 |

### B. 传输进行中

| 边界 | 期望行为 | 覆盖 |
|---|---|---|
| 挂起期(尚未接受)就来传文件 | 403 | 〔测〕 |
| token / 来源 IP / 文件标识 任一不匹配 | 403 | 〔测〕 |
| 多个文件同时传 | 各传各的,互不干扰;**全部收完**才算这次传输完成 | 〔测〕 |
| 重复传一个**已经收到**的文件 | 幂等:丢弃重复内容,不重复落盘,仍回成功 | 〔测〕 |
| 单个文件传输耗时超过空闲阈值 | **不算空闲**:收到的每个字节都算有字节在动,包括上面那条被丢弃的重复内容 | 〔测〕 |
| The desktop puts a wholly written file in place | Not idle, however long it takes: the file is received | 〔测〕 |
| 除上一行外,真的没有字节在动;发送方那侧长时间没有字节被传输层接受;对端收完了却迟不回应 | 按空闲处理,见「传输中途连接断开」 | 〔测〕 |
| 两端同时判定超时 | 接收方先放手,两端阈值的序关系见 ADR-0020 | 〔门〕 |
| The sender cancels the whole transfer midway | The receiver stops receiving, deletes the temporary files, bytes it held for a resume included, and ends the session. On the desktop and on the iPhone alike, each file of it not yet received shows 已取消 / Cancelled | 〔测〕 |
| 取消时某个文件**已经落盘完成** | 该文件留下;取消之后才落盘完成的文件不报告为已接收 | 〔测〕 |
| 传输中途连接断开 | transfer-chat::REQ-012;对端不支持续传时 transfer-chat::REQ-015 | 〔测〕 |
| A waiting file whose original the sender deleted or moved meanwhile | It fails on the sender's side as section D's local-file row says, and the receiver goes on waiting as transfer-chat::REQ-012/AC-07 says for a transfer it finds gone | 〔测〕 |
| A received file with kept bytes whose name another file in that folder took meanwhile | The other file is untouched, also when the kept bytes are deleted; the resumed file is completed under the next free name in that folder | 〔测〕 |
| A waiting file whose original the sender changed meanwhile | It continues, and fails its SHA-256 check once complete (transfer-chat::REQ-013/AC-02), or by transfer-chat::REQ-008/AC-05 when it grew; a resend then starts from zero | 〔测〕 |
| The last file of a transfer arrives, fails, or is cancelled by either side (transfer-chat::REQ-012/AC-06), while the answer for an earlier file that arrived whole has not reached the sender | transfer-chat::REQ-012/AC-08 | 〔测〕 |
| The app that cancelled a waiting file (transfer-chat::REQ-012/AC-06) is closed before the other side learns of it | After it starts again, a sender tells the receiver and a receiver answers the sender 410, until the file's 24 hours from its stop (transfer-chat::REQ-012/AC-05) are over | 〔测〕 |

### C. 落盘

| 边界 | 期望行为 | 覆盖 |
|---|---|---|
| 文件名含路径穿越(`../`、绝对路径) | 只取文件名本身,不允许写出接收目录 | 〔测〕 |
| 接收目录已有同名文件 | 自动加后缀,**绝不覆盖**。判重必须是原子占位,不能"先查再写"——并发同名会在查与写之间互相覆盖 | 〔测〕 |
| 磁盘写满 | 该文件转失败并给出"磁盘空间不足",删除残留;**同批其他文件不受影响** | 〔测〕 |
| 内容校验不通过,或接收途中临时文件被删、续传中被截短 | 该文件转失败并给出"校验失败",不留下"已接收"的假象 | 〔测〕 |
| Storing fails in a waiting transfer | The file waits on, and resumes from zero | 〔测〕 |
| 临时文件与最终文件跨盘 | 不允许——必须同目录,否则改名不是原子操作 | 〔缺〕 |
| 接收目录不存在或不可写 | 自动接收要退回询问,不能默默失败 | 〔测〕 |
| 超大文件 | 全程流式,内存占用与文件大小无关(ADR-0020) | 〔测〕 |
| A received file on macOS | Carries the system's quarantine attribute, naming Transfer, from the moment it has its final name; if it cannot be set, the file is still received and the failure is logged (electron-security::REQ-001) | 〔测〕; the Mac App Store build is not measured (electron-security, Testing Decisions) |

### D. 发送侧的失败分类

用户看到的必须是**具体原因**,不是笼统"失败"。分类按此顺序判定:先看在线状态,再看传输层错误码,最后才回落到关键词猜测。

| 来源 | 边界 | 覆盖 |
|---|---|---|
| 对端状态 | 已离线 / 正忙 / 未在监听 / 对方内部错误 | 〔测〕 |
| 连接与信任 | 连接超时(如对方开 VPN 全隧道)/ 证书指纹不匹配 / 网络错误 | 〔测〕 |
| 信任 fail-closed | **本机没有对端指纹时必须响亮失败**,不得静默放行 | 〔测〕 |
| 协议兼容 | 对方无法解析请求 / 对方要求 PIN(本项目未实现 PIN,仅识别并提示)/ 请求过于频繁 | 〔测〕 |
| 本地文件 | 选中后文件被删或移动 / 没有读取权限 | 〔测〕 |
| 组批时机 | **"这个文件不能发"的判定必须在组批之前完成**,不得因一个文件不能发而把同批正常文件一起判失败 | 〔测〕 |
| 目录 | 选中的是文件夹(含 macOS 应用程序包这类"看起来是单个文件"的目录)→ 该条明确提示不支持,同批普通文件照常发送 | 〔测〕 |
| 同一对端连发多条 | transfer-chat::REQ-016/AC-01;文本撞上对方因本机的文件而 busy 时见 transfer-chat::REQ-016/AC-04 | 〔测〕 |

### E. 文本消息

| 边界 | 期望行为 | 覆盖 |
|---|---|---|
| 一条纯文本 | 编码成特殊"文件"随协商请求送达,不走传输通道,对方回 204 | 〔测〕 |
| 文本 + 文件混在一批 | 不按文本处理,走正常传输 | 〔测〕 |
| A single `text` or `text/plain` file without `preview` (from LocalSend: a `.txt` file, and since 1.19 a text over 16 KB) | A file like any other. With `preview`, an empty one included, it is a text message. The desktop and the iPhone do the same | 〔测〕 |
| A text over 32 KiB (32 × 1024 bytes in UTF-8; exactly 32 KiB is still a text message) | Not sent as a text message but as a file holding the whole text, named as in transfer-chat::REQ-007/AC-02 except that the prefix is 文本_ (Chinese interface) or text_ (English interface) and the ending is .txt. The sender's conversation shows one sent file message; the receiver gets an ordinary file message, asked or auto-accepted under transfer-chat::REQ-008. It goes in the attachment lane (transfer-chat::REQ-016/AC-01), and its file stays in the app's own data folder. When it does not arrive: transfer-chat::REQ-006/AC-03 | 〔测〕 |
| Writing that file fails (disk full, no permission) | Nothing is sent and the peer is not contacted: the sender's conversation shows a failed text message with the whole text, labelled 磁盘空间不足 / Not enough disk space when the disk is full and 失败 / Failed for any other cause | 〔测〕 |
| 正文超长: a text message of more than 64 KiB (64 × 1024 bytes in UTF-8) reaches the receiver | Cut to its first 64 KiB, counted in bytes, not characters; exactly 64 KiB is not cut. A character the cut splits becomes one U+FFFD, so the stored text can be up to 2 bytes over 64 KiB | 〔测〕 |
| 非 ASCII 正文 | 长度按字节算,不按字符数 | 〔测〕 |
| 连发两条相同内容 | 两条都要收到,不能被当成重复丢掉 | 〔测〕 |
| 文本不受自动接收开关限制 | 始终自动接收 | 〔测〕 |

### F. 传输速度与总耗时

| 边界 | 期望行为 | 覆盖 |
|---|---|---|
| 传输中显示速度 | 进度事件不带时间戳,速度按两帧之间的字节增量算并**平滑**——瞬时增量会在几十到几百 MB/s 之间乱跳 | 〔测〕 |
| 第一帧还算不出速度 | 该位留空,**不得显示 0 MB/s** ——那会让人以为卡住了 | 〔测〕 |
| 时间差为 0 / 时钟回拨 / 字节倒退 | 一律保持上次读数,不产生 Infinity 或负速度 | 〔测〕 |
| 用时的计时起点 | 发送方是**点发送那一刻**(含发送前算摘要那段,即 transfer-chat::REQ-017 的 准备中…);接收方是**点接收那一刻**(此前是用户自己在犹豫,不算传输) | 〔测〕 |
| 传输中的用时 | 随进度帧刷新,所以它在走;帧停了数字也停——那时传输本就卡住,停住是诚实的 | 〔缺〕 |
| 终态的用时 | 定格落库,**已有值不覆盖**(幂等重传、重复 respond 不得改写) | 〔测〕 |
| 没发生过传输的终态 | 拒绝、过期不记耗时——一个字节都没传过,给它一个耗时是编造 | 〔测〕 |
| 文本消息 / 图片消息 | 都不显示用时:文本气泡没有文件行,图片传完变缩略图也没有 | 〔测/人工〕 |
| 失败 | 显示用时——花掉的时间是事实 | 〔测〕 |
| **升级前的老消息** | 该字段为空,右端**整个不出现**,不得退化成 `0s` 或空出一块 | 〔测〕 |
| 重启后失去起点的消息 | 同上,宁可不显示也不拿消息创建时刻硬算 | 〔测〕 |
| 用时与速度的位置 | 用时钉在文件大小行的右端,位置不随状态变化:传输中走着、完成后停在总时长,不因传完而挪窝、不新增行。进度条下面那行,百分比在左端、速度在右端;完成后进度条连同该行一起消失。用时与速度的数字前不加「用时」/ Elapsed 一类前缀 | 〔人工〕 |
| 时长格式 | 统一 `h/m/s`,**不随语言变**、不加空格;不足 1 时不写 h、不足 1 分不写 m;不足 1 秒向上取整成 `1s` | 〔测〕 |

### G. 表结构演进(见 ADR-0021)

| 边界 | 期望行为 | 覆盖 |
|---|---|---|
| 老用户升级 | 每次启动自检列是否齐全,缺的补上。**不能只把新列写进建表语句**——那对已存在的表是 no-op,老用户第一次写就抛异常,而这条路径只在"老库+新代码"下才走,日常开发碰不到 | 〔测〕 |
| 迁移重复执行 | 幂等,已有的列跳过 | 〔测〕 |
| 迁移不得丢数据 | 老行的既有字段一个不少 | 〔测〕 |
| 用户降级回旧版 | 旧版的 INSERT 不带新列,必须仍能写入——**新增列必须可空** | 〔测〕 |
| 加列却忘了让 migrate 补 | 在结构上不可能:建表与补列从同一份声明派生 | 〔门〕 |
| 下次改表结构 | 把改动前的建表语句追加进历史快照,否则从那个版本升级的路径失去覆盖 | 〔缺〕靠人记得 |

### H. 聊天流与持久化

| 边界 | 期望行为 | 覆盖 |
|---|---|---|
| 进度更新 | 只走实时推送,**不落库**;节流窗口内合并,但**终态必须强制推送**,否则界面停在 99% | 〔测〕 |
| 同一文件失败后重试 | 新一轮的首帧要立刻推,不被上一轮的节流残留吞掉 | 〔测〕 |
| 并发多文件的进度 | 按文件标识精确对应,不张冠李戴 | 〔测〕 |
| 历史分页 | 有上限,超出被钳制 | 〔测〕 |
| 状态是无约束文本列 | 读到**联合类型之外**的值(用户装过新版本写了库、再降级回旧版)必须优雅降级:集合归属写成覆盖每个成员的查表并收敛成布尔,映射查表要带兜底 | 〔测〕 |
| 应用退出 | 挂起中的确认全部拒绝 + 库里待定消息标记过期,否则发送方要等到协议默认超时(以天计) | 〔测〕 |
| Files dropped anywhere on the window but the message list, or a link or text dropped anywhere but a text field | Nothing happens: nothing is sent and the window stays where it is; the message list still receives a drop, and text or a link dropped into a text field is inserted (electron-security::CON-002) | 〔测〕 with drops made in the page; a real drop from the desktop is not measured (electron-security, Testing Decisions) |
| 时间相同(同一毫秒)的几条消息 | 会话里按存入的先后排,重启前后一样 | 〔测〕 |

### I. Image context menu and copy

| Boundary | Expected behaviour |
|---|---|
| Original deleted or moved after its thumbnail appeared, then 复制图片 | transfer-chat::US-001/AC-04 |
| Original replaced by something undecodable (not an image, or a format that does not show, transfer-chat::REQ-019) | transfer-chat::US-001/AC-04 |
| Original replaced by a different image at the same path | That image is copied: copying reads the file at the moment of copying, not the thumbnail on screen |
| Sent image whose original the user later moved or deleted | Sent files point at the user's own path, so this is the deleted case above. Sent screenshots and pasted images point at the app's internal copy, which is kept, so they still copy — a sent image copies through the menu like a received one |
| An image made to take all the time or the memory there is, such as an SVG whose elements repeat each other without limit | transfer-chat::REQ-019/AC-04. The window stays usable meanwhile. Other images, and a copy, wait until it has been stopped. It is not decoded again until the app is restarted or the file changes |
| An image whose thumbnail shows but whose full size goes over a limit of [electron-security::CON-007](electron-security.md) | The thumbnail stays, and 复制图片 leaves the clipboard as it was. A click opens nothing, unless the view is given the file itself (electron-security::CON-007/AC-05) |
| Many images | Those that wait for their turn are decoded from the newest to the oldest. An image the user clicks or copies, and those of a conversation opened meanwhile, come before them. So do those of the earlier messages that scrolling up adds (transfer-chat::REQ-020/AC-01) |
| The file is moved or deleted after 复制文件 | Pasting gives no file: the clipboard refers to the file and does not hold it |
| EXIF orientation 2–8 (mirror, 180°, 90° either way, transpose, transverse) | transfer-chat::US-001/AC-05, transfer-chat::REQ-001/AC-01 |
| No EXIF, orientation 1, 0 or above 8, truncated or malformed EXIF | Treated as stored; never an error |
| Orientation of a JPEG recorded in XMP only, or of a PNG in an `eXIf` chunk | Not honoured: copied and thumbnailed as stored, also where the full-size view honours it |
| PNG or JPEG whose end is missing | Shown and copied with the part that is there; a PNG may then be turned by an `eXIf` chunk. When nothing of the picture itself is there, transfer-chat::REQ-019/AC-04 |
| Very large photo (tens of megapixels) | Copies completely, scaled down only as electron-security::CON-007/AC-06 says. The window may not answer for some seconds while it is put on the clipboard |
| Upright portrait taller than 4:3 (e.g. 9:16) | The thumbnail is generated 180 wide, or 1080 high when that is narrower, and shown at most 240 high, scaled down narrower |
| Image still waiting, transferring, rejected or failed | The ordinary file row, without the buttons and the menu of transfer-chat::REQ-019/AC-04 |
| Right-click before the thumbnail has loaded | The loading placeholder has no menu |
| Esc while the menu is open | Over the conversation the menu stays until a click or a scroll. In the full-size view Esc closes the menu and the view |
| The app quits after copying | The image stays on the clipboard: the platform clipboard holds the data, not the app |
| Image with transparency | Kept as far as the platform clipboard image allows; how the target app draws transparent areas is up to that app |
| Pointer near the window's right or bottom edge | transfer-chat::REQ-002. The smallest window (640×600) is always larger than the menu |
| Menu open, then the stream scrolls or the user clicks elsewhere | The menu closes. In the full-size view that click closes the menu only, and the next one the view |
| Right-click another image while the menu is open, or the same image again | One menu stays open, at the new pointer: any right-click closes the open menu first. |
| Language switched while the menu is open | Cannot happen: the language is changed in Settings, and the click that opens Settings closes the menu |
| Window resized while the menu is open | The menu keeps its place; any click or scroll closes it |
| Upgrading with earlier image messages | Their thumbnails are regenerated on display and show upright (transfer-chat::REQ-001/AC-02) |
| 保存图片 / 用系统程序打开 on a photo with an EXIF orientation | Saving copies the original bytes (EXIF included), opening hands the file to the system |

## Implementation Decisions

Images (transfer-chat::US-001, transfer-chat::REQ-001, transfer-chat::REQ-019):

- Electron's own image decoder reads PNG and JPEG only, and ignores the EXIF orientation of a JPEG, which the full-size view applies.
- Chromium decodes GIF, WebP, BMP and SVG too, but no HEIC; macOS's own `sips` does. Where that is done: [electron-security::CON-007](electron-security.md).
- Explorer pastes a file only from the clipboard format `CF_HDROP`, which Electron cannot write; Windows PowerShell's `Set-Clipboard` writes it.

Resuming an interrupted transfer (transfer-chat::REQ-012 to transfer-chat::REQ-015, ADR-0028). The extension adds to LocalSend v2; a peer that does not know it ignores the added fields and never makes the added requests:

| Exchange | Contract |
|---|---|
| `POST /api/localsend/v2/prepare-upload`, request | Each entry of `files` from a Transfer sender carries `resumeKey`, a random string made for that file when it is first sent and carried by a resend of it (transfer-chat::REQ-014/AC-04), never by another send. |
| `POST /api/localsend/v2/prepare-upload`, answer | A receiver that resumes adds `resume`, an object from each accepted file's `fileId` to the number of bytes it holds for that file under the sender's fingerprint and `resumeKey`, with the same size and `sha256` (0 when it holds none). A sender that finds `resume` treats the receiver as one that resumes. |
| `HEAD /api/localsend/v2/upload?sessionId=…&fileId=…&token=…` | Asks how many bytes the receiver holds. 204 with the header `Upload-Offset: <bytes>`; 409 while the receiver is busy with another request (transfer-chat::REQ-012/AC-04); 410 when the file was cancelled; 404 when the receiver no longer knows the session or the file. The address is not checked for a waiting file (transfer-chat::REQ-012/AC-03). |
| `POST /api/localsend/v2/upload?…` with the header `Upload-Offset: <bytes>` | The body is the file from that byte on. 409 with `Upload-Offset` set to the bytes held when it differs from them. A request without the header is a plain upload from the first byte, and the receiver drops any bytes it held for the file. |
| `DELETE /api/localsend/v2/upload?sessionId=…&fileId=…&token=…` | The sender cancelled that waiting file (transfer-chat::REQ-012/AC-06); sent once the receiver is reachable again. 204, and 404 when the receiver no longer knows it. |

While a request to upload a file is still in flight, the receiver answers 409 to another request for that file: to `HEAD`, ending the request in flight (on the desktop not one that has come whole); to `POST`, with no `Upload-Offset` in the answer.

Two lanes (transfer-chat::REQ-016). Every device info Transfer sends, the announcement and the body and answer of `POST /api/localsend/v2/register`, carries `textsAlongsideFiles: true` ([discovery::REQ-001/AC-02](discovery.md)). A device info without that field, or with any other value, does not state it.

Persisted on the desktop: four nullable columns of the messages table (ADR-0021), and the tables of kept cancels and kept receipts. A version that does not know `waiting`, `interrupted` or `cancelled` reads them as values outside the union, which section H covers.

| Column | Type | Meaning |
|---|---|---|
| `resume_key` | TEXT | A sent file: the `resumeKey` it carries. A received file: the sender's `resumeKey`. |
| `partial_path` | TEXT | A received file that stopped before it was complete: where its kept bytes are, while they are kept. Also set from when a file of a transfer that resumes starts to be received, so that bytes a crash leaves behind are found at the next start; cleared when the file is complete, or its bytes are deleted or taken up by a resend. |
| `sha256` | TEXT | A received file: the SHA-256 the sender stated, which a resend must match to continue. |
| `stopped_at` | INTEGER | Milliseconds since the epoch when the file's transfer stopped, from which the 24 hours of transfer-chat::REQ-012/AC-05 and transfer-chat::REQ-013/AC-01 count. Null while the file is being transferred. A received file that has kept bytes and no stop, because the app quit while receiving it, takes the time its kept bytes were last written, at the next start. |

The table `kept_cancels` holds, for each file the user cancelled while it waited (transfer-chat::REQ-012/AC-06), one row per cancelled upload, keyed by `session_id` and `file_id`. Removing or resending the file's message (transfer-chat::REQ-014/AC-02) leaves its row. A row is dropped when a sent file's receiver answers the `DELETE` with 204 or 404, and when the 24 hours from its `stopped_at` are over, at the latest at the next start after them. A column added to it later is nullable (ADR-0021).

| Column | Type | Meaning |
|---|---|---|
| `session_id`, `file_id`, `token` | TEXT | The cancelled upload: what the sender's `DELETE` and the receiver's 410 refer to. |
| `direction` | TEXT | `sent`: this device sent the file and tells its receiver. `recv`: this device answers the file's sender 410. A row with any other value is ignored. |
| `peer_fp` | TEXT | The other device's fingerprint. |
| `stopped_at` | INTEGER | Milliseconds since the epoch when the file stopped, from which its 24 hours (transfer-chat::REQ-012/AC-05) count. |

The table `kept_receipts` holds one row for each file that arrived whole from a sender that resumes (transfer-chat::REQ-012/AC-08), keyed by `session_id` and `file_id`, written when the file arrives. A row is dropped when its 24 hours are over, at the latest at the next start after them. A column added to it later is nullable (ADR-0021).

| Column | Type | Meaning |
|---|---|---|
| `session_id`, `file_id`, `token` | TEXT | The upload that the sender's `HEAD` and its confirming `POST` refer to. |
| `size` | INTEGER | The file's size in bytes, answered as `Upload-Offset`. |
| `ended_at` | INTEGER | Milliseconds since the epoch from which the row's 24 hours count: when its transfer stopped, or when no file of it was left to receive. Null while its transfer goes on; a row still null at a start takes that start's time. |

`status` gains `waiting`, and `error_reason` gains `interrupted` (传输中断 / Transfer interrupted) and `cancelled` (已取消 / Cancelled). At start a `waiting` message turns `failed` with `interrupted`. A sent file is stored as `accepted` from the receiver's acceptance while it is transferred, and as `waiting` while it waits; at start a file message stored as `accepted` also turns `failed` with `interrupted`.

## 明确不做的

- **独立的传输历史页面**:历史就是聊天流。
- **取消已落盘的文件**:取消只能删掉还没写完的。
- **Cancelling a file while it is being transferred**: only a waiting file has 取消 / Cancel (transfer-chat::REQ-012/AC-06): a transfer in progress ends by itself, a waiting one can last up to 24 hours.
- **Pausing a file being sent**, on the desktop and on the iPhone: the owner decided against it. A file being sent goes on until it ends or waits for its connection, and a waiting file can be cancelled (transfer-chat::REQ-012/AC-06).
- **Resending a declined message on the desktop**: the receiver declined it; to offer it again the user sends the file again, from zero.
- **一次性 token / 防重放**:同 token 重传已收文件按幂等处理;跨会话的 token 因绑定会话与来源 IP 而自然失效。
- **防主动冒充**:身份广播本身是明文,同网段的主动攻击者可以冒充任意对端(与官方 LocalSend 同级局限,见 ADR-0004)。**接收确认是唯一的人肉防线**,请在可信局域网使用。
- **PIN 校验**:只识别对端要求 PIN 并提示,不实现。
- **多播报文伪造 / 放大攻击**:属发现层,不在本模块处理。
- **总时长上限**:选了空闲语义就意味着放弃它;涓流可以让传输无限期挂着(ADR-0020 的负面后果)。
- **Marking a text the receiver cut**: a cut text shows no mark or note that it was cut. A sender that follows the limit in section E never sends a text message longer than the receiver keeps, so only a sender that ignores that limit causes a cut.
- **A file reference on the clipboard for an image the chat shows**: 复制图片 / Copy Image gives pixels only (transfer-chat::US-001/AC-02), because a chat app that sees a file reference may attach a file instead of inserting the image.
- **Showing a HEIC on Windows**: Electron cannot decode one, and Windows does only with extensions the user has to install.
- **Feedback after copying an image** (a "Copied" toast, or an error on failure): it matches the screenshot's copy exit and the image menu's other two items, which give none either.

## 已知缺口

按诚实原则记,不用"覆盖率"掩盖:

- **落盘前无磁盘空间预检**。空间不足表现为传到一半失败,而不是一开始就拒绝。
- **临时文件跨盘的约束靠约定而非检查**。目前临时文件与最终文件同目录,这个前提没有断言守着。
- **两端用真实常量值的联动没测**。生产是发送方 45 秒、接收方 30 秒 + 5 秒扫描,自动化测试全用注入的小值;真断线时"谁先放弃"只在推理层面成立。**补测条件**:一条独立于默认 CI 的长跑用例。
- **GB 级端到端没测**。
- **组批前的可发性校验对"发送后才出现的错误"无能为力**(比如组批后文件才被删)。
- **大文件计算校验值期间用时不走**。气泡显示 准备中… / Preparing…(transfer-chat::REQ-017),计时也从点发送算起;但传输中的用时靠进度帧驱动,而算摘要期间还没有帧,所以那段时间里数字不动。
- **The Show in Folder button of a long text that did not arrive (transfer-chat::REQ-006/AC-03) does not go when its file is deleted.** The file is looked for when the message is shown or changes status, not continuously: a `.txt` deleted while its message stays on screen keeps the button until the message is shown again, and clicking it then opens nothing.

- **历史 schema 快照靠人在下次改表时记得追加**。
- **That a failed copy shows nothing (transfer-chat::US-001/AC-03, its failure half) has no automated check.** The success half is checked for text only: feedback without text (an icon alone) would not be caught.
- **Whether a real pointer reaches the thumbnail, with nothing covering it, is checked by rendering, not by the tests.**
- **The orientation of a JPEG recorded in XMP only, or of a PNG in `eXIf`, is not honoured**; see boundary group I.
