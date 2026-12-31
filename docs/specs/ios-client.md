# iPhone app

> Related: ADR-0002 (a device is identified by the fingerprint of its certificate) · ADR-0004 (HTTPS with pinned self-signed certificates) · ADR-0005 (no subnet scanning) · ADR-0020 (idle timeouts) · ADR-0026 (how the iPhone app finds devices) · ADR-0027 (background transfers and notifications) · ADR-0028 (resuming an interrupted transfer) · ADR-0029 (texts and attachments in two lanes) · ADR-0031 (messages in SQLite)

## Problem Statement
An iPhone cannot exchange messages or files with a Windows computer directly; they go through another app's servers.

## Solution
A Transfer app for the iPhone that talks to Transfer on Windows and macOS over the LAN, in both directions, with the same conversation for texts and files. Three tabs, 聊天 / Chats, 文件 / Files and 设置 / Settings, hold the conversations, everything that was received, and the settings.

## Functional Requirements

### ios-client::REQ-001 Finding devices

- ios-client::REQ-001/AC-01: 添加电脑 / Add a Computer takes an IP address or a computer name, with an optional `:port`; without one the port is 53317. A name without a dot is tried as `<name>.local` first and then as typed.
- ios-client::REQ-001/AC-02: A device is added when it answers `POST /api/localsend/v2/register` at that address and the fingerprint it states is that of the certificate it presented. Its conversation then opens.
- ios-client::REQ-001/AC-03: A device that registers with the phone, sends it a text or files, or whose announcement the phone receives, is added without being typed.
- ios-client::REQ-001/AC-04: Devices are kept until the user removes them, except as ios-client::REQ-001/AC-09 says. While the app is open it registers with each every 5 seconds, which also puts the phone in that computer's device list; it tries at most 32 of the devices the user has used (ios-client::REQ-001/AC-09) and 32 of the others at a time, and the rest as those are done with, online ones first. One whose answer is not there whole after 3 seconds has not answered. A device that neither answers nor calls for 15 seconds is offline.
- ios-client::REQ-001/AC-05: An offline device is looked for at its last address, at what the user typed, and at the host name in its name when the name has the form `<user>'s <host>`. Only a device that presents the saved fingerprint's certificate counts as found.
- ios-client::REQ-001/AC-06: Removing a device asks first, by the name of the device, and deletes its conversation, with the bytes kept of its failed files ([transfer-chat::REQ-013/AC-01](transfer-chat.md)). Received files stay. A computer that is still online is found again and comes back with an empty conversation.
- ios-client::REQ-001/AC-07: The app sends and hears the announcements of [discovery::REQ-001](discovery.md), with `deviceType` "mobile", where iOS lets it. A computer that hears the phone appears on the phone by itself; adding its address is for when it does not.
- ios-client::REQ-001/AC-08: Computers show the phone under a name the user can change in the settings. Until one is chosen it is the phone's model, such as "iPhone 15 Pro", or "iPhone" when iOS does not know the model. The first start asks for a name once; leaving it blank keeps the model.
- ios-client::REQ-001/AC-09: The list holds at most 500 devices, save for those the user adds by address when no room can be made. When it is full, a device that would be added without being typed takes the place of one the user has not used, that is, neither added by its address nor opened the conversation of. Those there is no message with go first, then the others, and among each the one heard from longest ago. One with which a transfer goes on, waits for its connection or waits for the user's answer is not dropped. A dropped device goes as a removed one does (ios-client::REQ-001/AC-06), without asking. From a list of more than 500, such as one an earlier version saved, as many are dropped at once as leave 499, or none when that many cannot be. When no room can be made, the new device is not added, its announcements get no answer, and the texts and files it sends are answered 403. A device the user adds by its address makes room the same way, and is added also when there is none.

### ios-client::REQ-002 Sending

- ios-client::REQ-002/AC-01: A conversation sends texts, photos and videos from the photo library, and files from the Files app, several at a time. "+" opens a panel in the keyboard's place with the latest photos and videos, 全部照片 / All Photos, and 文件 / Files.
- ios-client::REQ-002/AC-06: Photos picked in the panel are numbered in the order picked. The send button sends them after the text in the message field when there is one, and their messages appear in the order picked. What is chosen in 全部照片 / All Photos or 文件 / Files goes out at once. Closing the panel, or going back to the message field, drops what was picked.
- ios-client::REQ-002/AC-07: Send is available when there is a text or a picked photo.
- ios-client::REQ-002/AC-02: A video from the photo library goes in the format the library stores it, HEVC included. A photo that is a JPEG, PNG or GIF goes as it is. One in any other format goes as a JPEG that keeps its EXIF orientation, or, when it has transparency, as a PNG turned upright by its EXIF orientation.
- ios-client::REQ-002/AC-08: The first time the user sends a photo or video from the library, the app asks for access to the library: 用于读取你要发送的照片和视频，并在它们需要从 iCloud 下载时显示进度。 / Used to read the photos and videos you send, and to show their progress when they download from iCloud. With access to an item, full or limited to a selection that includes it, the app takes the item from the library itself. Its message appears as soon as it is picked, or the first time once the question is answered. It shows the file name, and the size once the file is taken. The file goes under its name in the library, with the extension of the format it goes in (ios-client::REQ-002/AC-02), and as edited when it was edited.
- ios-client::REQ-002/AC-09: While the library downloads the item from iCloud, its message shows 正在从 iCloud 下载 / Downloading from iCloud with N% at its end, and its card shows that progress. Only an item the library has stated is not on the phone shows it. While the file is taken in any other way, the message shows 准备中… / Preparing…, which then goes on as [transfer-chat::REQ-017/AC-01](transfer-chat.md) says.
- ios-client::REQ-002/AC-10: Without access to an item, refused or limited to a selection without it, the system picker hands the item over. 正在准备文件… / Preparing files… shows above the message field until it has, and nothing mentions iCloud. The messages of a pick with such items appear once the picker has handed them over, all together, in the order picked.
- ios-client::REQ-002/AC-11: Each photo or video of a pick goes to the receiver in a request of its own as soon as it has been taken from the library or handed over by the picker, without waiting for the other items of the pick.
- ios-client::REQ-002/AC-12: While an item is taken from the library, its message offers 取消 / Cancel. Cancelling stops the download, and the message shows 已取消 / Cancelled.
- ios-client::REQ-002/AC-13: An item whose download from iCloud fails, after the library stated that it is not on the phone, fails with 无法从 iCloud 下载 / Couldn't download from iCloud. An item that cannot be taken for any other reason fails with 无法读取所选的文件 / Couldn't read the selected files.
- ios-client::REQ-002/AC-14: 重新发送 / Send again on a photo or video whose file was not taken takes the item from the library again, as ios-client::REQ-002/AC-08 to ios-client::REQ-002/AC-13 say.
- ios-client::REQ-002/AC-03: A text longer than 32 KiB in UTF-8 is sent as a `.txt` file.
- ios-client::REQ-002/AC-04: Sends to one device go in a text lane and an attachment lane, as [transfer-chat::REQ-016/AC-01](transfer-chat.md), [transfer-chat::REQ-016/AC-02](transfer-chat.md), [transfer-chat::REQ-016/AC-04](transfer-chat.md) and [transfer-chat::REQ-016/AC-05](transfer-chat.md) say.
- ios-client::REQ-002/AC-05: A file shows its progress. 已送达 / Delivered stands under the last message that arrived and under no other; a message that failed or was declined has the reason under it, and offers 重新发送 / Send again.

### ios-client::REQ-003 Receiving

- ios-client::REQ-003/AC-01: Texts are accepted always, also while files are asked about or received ([transfer-chat::REQ-016/AC-03](transfer-chat.md)), except from a device the list has no room for (ios-client::REQ-001/AC-09) and while the phone cannot keep them (ios-client::REQ-006/AC-05). Files are asked about, wherever the user is in the app, with the sender, the number of files, their size and the first three names. Without an answer in 5 minutes the request expires.
- ios-client::REQ-003/AC-02: With 自动接收文件 / Accept files automatically on (off by default), files are not asked about.
- ios-client::REQ-003/AC-03: Received files are in the app's folder in the Files app. A taken name gets ` (1)`, ` (2)` and so on. A file whose SHA-256 differs from the sender's is not kept.
- ios-client::REQ-003/AC-04: Tapping a received file, in its conversation or in the Files tab, opens its preview; a long press offers the system's share sheet.

### ios-client::REQ-004 In the background

- ios-client::REQ-004/AC-01: The app is on the network while it is in front, and in the background until 5 seconds after the last transfer is over. A transfer that begins within that time is taken like any other.
- ios-client::REQ-004/AC-02: The screen does not lock by itself during a transfer.
- ios-client::REQ-004/AC-03: On iOS 26 and later, file transfers that began in front go on in the background until they are over. iOS shows 正在传输文件 / Transferring files with the progress and the number of files left, and reports a failure when a file failed; a declined file is no failure.
- ios-client::REQ-004/AC-04: When the background transfer ends, whether the user or iOS ends it, and on earlier versions when the time iOS allows is over, what is under way waits for the connection (ios-client::REQ-011/AC-02).
- ios-client::REQ-004/AC-05: Taking a picked item from the library (ios-client::REQ-002/AC-08) counts as a file transfer for ios-client::REQ-004/AC-01 to ios-client::REQ-004/AC-03. When the background transfer or the time iOS allows ends before the item is taken, its message fails with 传输中断 / Transfer interrupted.

### ios-client::REQ-005 Language and appearance

- ios-client::REQ-005/AC-01: The interface is in Simplified Chinese or English, following iOS's language setting, and in English for every other language, Traditional Chinese included.
- ios-client::REQ-005/AC-02: Light and dark follow iOS.

### ios-client::REQ-006 What the phone keeps

- ios-client::REQ-006/AC-01: The phone keeps the identity computers know it by, the fingerprint of its certificate ([ADR-0002](../adr/0002-fingerprint-as-device-identity.md)), across restarts and updates of the app.
- ios-client::REQ-006/AC-02: Conversations are kept across restarts, until the device is removed (ios-client::REQ-001/AC-06) or dropped (ios-client::REQ-001/AC-09).
- ios-client::REQ-006/AC-03: A device in the list shows the number of messages received from it since its conversation was last open; opening the conversation clears it. The Chats tab shows the sum over all devices.
- ios-client::REQ-006/AC-04: However many messages are kept, and however long their texts are, the app starts and opens a conversation without taking all of them into memory, save for what an earlier version kept, until the app has taken it over (Implementation Decisions).
- ios-client::REQ-006/AC-05: While the phone cannot keep another message, as when its storage is full, a text or a file request that arrives is answered 500, or 403 where ios-client::REQ-001/AC-09 says so, and nothing of it shows on the phone: it fails at its sender. The conversations show as before, also when the app starts then, and a text the user sends that does not go as a file (ios-client::REQ-002/AC-03) goes out and shows. It is kept once it can be; when the app closes before that, it is gone at the next start, and what the user removed meanwhile is back. The app goes back to taking what arrives without being started again.
- ios-client::REQ-006/AC-06: A text or a file that its sender was told arrived shows as arrived at the next start, however soon after the answer the app ended. The phone losing power, or having no room to keep that, can lose the last ones.

### ios-client::REQ-007 Notifications

- ios-client::REQ-007/AC-01: The permission for notifications is asked for when the first file transfer begins. Without it everything else works.
- ios-client::REQ-007/AC-02: While the app is on the network in the background, a text that arrives is shown as a notification with the sender and the text, and offered files with the sender, the number of files and their size, saying whether they wait for an answer.
- ios-client::REQ-007/AC-03: Tapping a notification opens the sender's conversation when the sender is in the device list. Bringing the app to the front clears its notifications.

> Pending: the app is signed with the `app-push-provider` value of the `com.apple.developer.networking.networkextension` entitlement, which Apple grants on request. Until then nothing is shown for what a computer sends while the app is closed or has left the network.

### ios-client::REQ-008 Pasting and copying

- ios-client::REQ-008/AC-01: Pasting into the message field while the clipboard holds files copied in the Files app, photos copied in Photos, or a picture sends them at once, with no confirmation. Text on the same clipboard is not pasted. A copied `.txt` file is a file; copied text, styled text and links are pasted as text.
- ios-client::REQ-008/AC-07: Files copied in the Files app go as they are, pictures among them. A photo copied in Photos, or a picture, goes in the format ios-client::REQ-002/AC-02 gives a photo from the library.
- ios-client::REQ-008/AC-02: A pasted file keeps its name, with the extension iOS uses for the format it goes in (`photo.jpg` arrives as `photo.jpeg`). A picture without a name is called 图片_ / image_ and a time stamp.
- ios-client::REQ-008/AC-03: A pasted folder, or a file that cannot be read, is reported as 无法读取所选的文件 / Couldn't read the selected files, and nothing of that paste is sent.
- ios-client::REQ-008/AC-04: A long press on a picture, received or sent, offers 复制图片 / Copy Image. A JPEG or PNG is copied as it is; any other format as a JPEG, or as a PNG when it has transparency, turned upright by its EXIF orientation.
- ios-client::REQ-008/AC-05: A picture that cannot be read leaves the clipboard as it was and is reported as 无法复制这张图片 / Couldn't copy the image.
- ios-client::REQ-008/AC-06: A long press on a text message, received or sent, offers 复制 / Copy, which puts its whole text on the clipboard.

### ios-client::REQ-009 The Chats tab and a conversation

- ios-client::REQ-009/AC-01: The Chats tab lists the devices: the online ones first, and within each group the one with the latest message first, then by name.
- ios-client::REQ-009/AC-02: A device's row shows whether it is online, the time of the last message (the day when it was not today), and one line: the file being transferred with its percentage, or else the last message. A line about a message that did not arrive, or that waits for the user's answer, says so.
- ios-client::REQ-009/AC-03: In a conversation the time stands above the first message and above each one sent or received 5 minutes or more after the one before it, or on another day.
- ios-client::REQ-009/AC-05: While a sent item downloads from iCloud (ios-client::REQ-002/AC-09), its device's line shows 正在从 iCloud 下载 N% / Downloading from iCloud N% with the file name, in place of the file's percentage.
- ios-client::REQ-009/AC-04: A conversation's title shows whether the device is online. A button beside it opens the files that device sent, as the Files tab shows them.

### ios-client::REQ-010 The Files tab

- ios-client::REQ-010/AC-01: The tab lists every file in the app's folder in the Files app, the folders the user made in it included, from all devices, newest first and grouped by day. A file still being received is not listed. Sent files are not listed.
- ios-client::REQ-010/AC-02: A file shows its size, the device that sent it and the time it arrived. One the user put or moved there, whose device was removed, or that has no message shows no device; one without a message shows when it was put in its folder.
- ios-client::REQ-010/AC-03: 全部 / All, 图片与视频 / Photos & Videos, 文件 / Documents and 其他 / Other narrow the list by the file name's extension: documents are PDF, text, word processing, spreadsheets, presentations, e-books, archives and installers; audio and whatever is not recognized is other. Photos and videos are shown as a grid of pictures.
- ios-client::REQ-010/AC-04: Search narrows the chosen kind to the files whose name, or whose device's name, contains what was typed. Among the files of one device it goes by the file name only.
- ios-client::REQ-010/AC-05: A file deleted or added in the Files app is gone from or in the list when the user comes back to Transfer.

### ios-client::REQ-011 Resuming an interrupted transfer

- ios-client::REQ-011/AC-01: Sending and receiving, the phone waits for a broken connection, keeps the bytes of a file that stopped, and resumes, as [transfer-chat::REQ-012](transfer-chat.md), [transfer-chat::REQ-013](transfer-chat.md), [transfer-chat::REQ-014/AC-04](transfer-chat.md) to [transfer-chat::REQ-014/AC-06](transfer-chat.md) and [transfer-chat::REQ-015](transfer-chat.md) say.
- ios-client::REQ-011/AC-02: A transfer under way when iOS suspends the app, or ends its background transfer, waits for the connection and continues once the app is in front again; it does not count as the app being closed.
- ios-client::REQ-011/AC-03: A file the phone receives whose last bytes have come when its transfer stops as ios-client::REQ-011/AC-02 says is received; only the other files of that transfer wait.

## Failure Modes and Boundaries

- The Local Network permission is denied: adding a device and sending say so and name the setting that allows it.
- The phone is on no Wi-Fi, wired or hotspot network: an address that cannot be reached, in adding a device or in sending, is reported as 手机没有连接 Wi-Fi / This phone isn't connected to Wi-Fi. A cable to a Mac does not count as a network.
- Another app holds port 53317: the next free port is used and is the one stated to peers.
- The computer's certificate is not the saved one: nothing is sent, and the message fails with 证书不匹配 / Certificate mismatch.
- The file the conversations are kept in is damaged: once the app comes upon the damage, at the start or later, a new file with the messages that can still be read takes its place, and the damaged one stays beside it. When it cannot be opened at all, the conversations are empty. While there is no room for the new file, the conversations show what the app can still find in the damaged one, some of them perhaps nothing, and ios-client::REQ-006/AC-05 applies. The devices and the received files stay; a file whose message cannot be read shows as one without a message (ios-client::REQ-010/AC-02).
- The file the conversations are kept in is not damaged and cannot be opened: the conversations are empty until it can be, and ios-client::REQ-006/AC-05 applies.
- The app is closed during a transfer: at the next start the message shows as failed, and a request that had no answer as expired.
- The app is closed while a picked item is taken from the library: at the next start its message has failed with 传输中断 / Transfer interrupted, and ios-client::REQ-002/AC-14 applies.
- A picked item is deleted from the library, or access to the library is taken away, before Send again: Send again finds an item that cannot be taken (ios-client::REQ-002/AC-13).

## Implementation Decisions

Conversations are kept in an SQLite database in the app's Application Support folder ([ADR-0031](../adr/0031-iphone-messages-in-sqlite.md)). The first is `messages.sqlite`. One that takes the place of a damaged one has the next number, from `messages-2.sqlite` on, and the one with the greatest number is in use. Of the damaged ones, only the one before it is kept. Its table `messages` has one row per message. Times are in seconds since 2001-01-01 00:00 UTC.

| Column | Type | Meaning | In `messages.json` |
|---|---|---|---|
| `place` | integer, primary key | Greater for a message that came later, which gives a conversation its order; never used again in the same file | Its place in the array |
| `id` | text, unique | The message's UUID, in upper case | `id` |
| `peer` | text | The other device's fingerprint | `peer` |
| `direction` | text | `sent` or `received` | `direction` |
| `date` | real | When the user sent it, or when it arrived | `date` |
| `status` | text | `transferring`, `waiting` (for its connection), `awaitingAnswer` (the user's), `done`, `declined`, `expired`, `failed` (a sent message) or `receiveFailed` (a received file) | `status`: an object whose one key is the status, `{"done":{}}` |
| `problem` | text, optional | Why it failed (below); only with `failed` and `receiveFailed` | In the status: `{"failed":{"_0":"offline"}}` |
| `text` | text, optional | The text of a text message; absent for a file | `content`: `{"text":{"_0":"…"}}` |
| `name`, `size`, `path` | text, integer, text; optional | A file's name; its size in bytes; and once there is one, where it is: a received file's name in the app's folder in the Files app, or the folder and name of the copy of a sent one in the `Outgoing` folder of Application Support. While a picked item is taken from the library (ios-client::REQ-002/AC-08) its message is `transferring` and has no `path` | `content`: `{"file":{"name":"…","size":0,"path":"…"}}` |
| `resume_key` | text, optional | A file's resume key ([ADR-0028](../adr/0028-resume-transfers-by-receiver-offset.md)): a sent file's own, or the one a received file came with | `resumeKey` |
| `sha256` | text, optional | A received file: the SHA-256 its sender stated | `sha256` |
| `partial_path` | text, optional | A received file: the name of the file holding its bytes so far, in the `Incoming` folder of Application Support; set and cleared as the desktop's column `partial_path` says ([transfer-chat](transfer-chat.md), Implementation Decisions) | `partialPath` |
| `stopped_at` | real, optional | When the file's transfer stopped. At the start, a received file with kept bytes and no time takes the time they were last written | `stoppedAt` |
| `library_item` | text, optional | A sent file: the local identifier of the library item it is taken from | `libraryItem` |

The `problem` of a sent message is `offline`, `timeout`, `refused`, `certificate`, `busy`, `rejected`, `protocolMismatch`, `pinRequired`, `rateLimited`, `peerError`, `fileMissing`, `localNetworkDenied`, `noWiFi`, `network`, or one of these:

| `problem` | Of | Meaning |
|---|---|---|
| `interrupted` | A sent file | It could not go on (transfer-chat::REQ-012/AC-05, transfer-chat::REQ-012/AC-07), or was still being taken from the library (ios-client::REQ-004/AC-05) |
| `cancelled` | A sent file | Cancelled while it waited, by either side, or while it was taken from the library (ios-client::REQ-002/AC-12) |
| `iCloudDownload` | A sent file | The item's download from iCloud failed (ios-client::REQ-002/AC-13) |
| `unreadable` | A sent file | The item could not be taken for another reason (ios-client::REQ-002/AC-13) |
| `storage`, `checksum`, `interrupted` | A received file | It could not be stored; its bytes are not the stated ones; it could not go on |
| `cancelled` | A received file | Cancelled: while it waited, by either side, or with its whole transfer by its sender ([transfer-chat](transfer-chat.md), section B) |

A row this version cannot read, such as one with another `status` or `problem`, is left out, and the others are read; for ios-client::REQ-001/AC-09 and in the count of ios-client::REQ-006/AC-03 it is a message all the same. A column added later is optional.

The files that arrived whole (transfer-chat::REQ-012/AC-08) are the rows of the table `receipts`, whose key is `session` and `file`. Rows are kept and dropped as the desktop's table `kept_receipts` says ([transfer-chat](transfer-chat.md), Implementation Decisions).

| Column | Type | Meaning | In `receipts.json` |
|---|---|---|---|
| `session`, `file`, `token` | text | The upload that the sender's `HEAD` and its confirming `POST` refer to | `sessionId`, `fileId`, `token` |
| `size` | integer | The file's size in bytes, answered as `Upload-Offset` | `size` |
| `ended_at` | real, optional | When the row's 24 hours start: when its transfer stopped, or when no file of it was left to receive. Absent while its transfer goes on; at a start a row without it takes that start's time | `endedAt` |

An earlier version kept both as JSON arrays in the same folder, `messages.json` and `receipts.json`, with one object per message or file; what is optional above can be missing there. At the start the app takes over what these files hold, in their order. An entry that cannot be read is left out. The files are deleted once all of it is on disk and would outlive the phone losing power. When it cannot be written, the messages show all the same and the files stay until it can be. A file that is no JSON array is not taken over and stays as `messages.json.damaged` or `receipts.json.damaged`. An earlier version does not read the database, and starts with empty conversations.

At the start, files in the `Incoming` folder that no message names are deleted, except when the messages cannot be read from the database.

The device list is kept in `devices.json` in the app's Application Support folder. A port in it outside 1 to 65,535, which an earlier version could keep, is read as 53317.

The cancels of waiting files (transfer-chat::REQ-012/AC-06) are kept in `cancels.json` in the app's Application Support folder, beside the database. It is a JSON array with one object per cancelled file. Entries are kept and dropped as the desktop's table `kept_cancels` says ([transfer-chat](transfer-chat.md), Implementation Decisions). An entry this version cannot read, such as one with another `direction` or a missing field, is left out, and the others are read.

| Field | Type | Meaning |
|---|---|---|
| `direction` | string | `sent`: the phone sent the file and tells its receiver. `received`: the phone answers the file's sender 410. |
| `peer` | string | The other device's fingerprint |
| `sessionId`, `fileId`, `token` | string | The cancelled upload: what the sender's `DELETE` and the receiver's 410 refer to |
| `stoppedAt` | number | When the file stopped, in seconds since 2001-01-01 00:00 UTC; its 24 hours (transfer-chat::REQ-012/AC-05) count from here |

## Out of Scope

- Deleting files in the Files tab: the Files app does that.
- Receiving with the app closed, or in the background with no transfer under way: iOS suspends the app and its sockets.
- Scanning the subnet for devices: ADR-0005.
- Screenshots, device aliases, and choosing the receive folder.
- Saving received photos and videos to the Photos app: they stay in the app's folder (ios-client::REQ-003/AC-03), as the owner decided.
- Pausing the download of a picked item from iCloud: it can only be cancelled (ios-client::REQ-002/AC-12).
- A copy button on a text message, as the desktop has ([transfer-chat::US-002](transfer-chat.md)): the owner kept the long press (ios-client::REQ-008/AC-06) as the way to copy a text.
- Running the iPhone app on a Mac: Macs have the desktop app.
- The App Store: the app is handed out through TestFlight, where a build stops opening 90 days after its upload.
