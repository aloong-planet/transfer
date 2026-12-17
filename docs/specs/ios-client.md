# iPhone app

> Related: ADR-0002 (a device is identified by the fingerprint of its certificate) · ADR-0004 (HTTPS with pinned self-signed certificates) · ADR-0005 (no subnet scanning) · ADR-0020 (idle timeouts) · ADR-0026 (how the iPhone app finds devices)

## Problem Statement
An iPhone cannot exchange messages or files with a Windows computer directly; they go through another app's servers.

## Solution
A Transfer app for the iPhone that talks to Transfer on Windows and macOS over the LAN, in both directions, with the same conversation for texts and files.

## Functional Requirements

### ios-client::REQ-001 Finding devices

- ios-client::REQ-001/AC-01: 添加电脑 / Add a Computer takes an IP address or a computer name, with an optional `:port`; without one the port is 53317. A name without a dot is tried as `<name>.local` first and then as typed.
- ios-client::REQ-001/AC-02: A device is added when it answers `POST /api/localsend/v2/register` at that address and the fingerprint it states is that of the certificate it presented. Its conversation then opens.
- ios-client::REQ-001/AC-03: A device that registers with the phone, or whose announcement the phone receives, is added without being typed.
- ios-client::REQ-001/AC-04: Added devices are kept until the user removes them. While the app is open it registers with each every 5 seconds, which also puts the phone in that computer's device list. A device that neither answers nor calls for 15 seconds is offline.
- ios-client::REQ-001/AC-05: An offline device is looked for at its last address, at what the user typed, and at the host name in its name when the name has the form `<user>'s <host>`. Only a device that presents the saved fingerprint's certificate counts as found.
- ios-client::REQ-001/AC-06: Removing a device asks first, and deletes its conversation. Received files stay. A computer that is still online is found again and comes back with an empty conversation.
- ios-client::REQ-001/AC-07: The app sends and hears the announcements of [discovery::REQ-001](discovery.md), with `deviceType` "mobile", where iOS lets it. A computer that hears the phone appears on the phone by itself; adding its address is for when it does not.
- ios-client::REQ-001/AC-08: Computers show the phone under a name the user can change in the settings. Until one is chosen it is the phone's model, such as "iPhone 15 Pro", or "iPhone" when iOS does not know the model. The first start asks for a name once; leaving it blank keeps the model.

> Pending: the app is signed with the `com.apple.developer.networking.multicast` entitlement, which Apple requires for announcements. Without it computers are found only as far as iOS lets the phone's announcements out, which a later iOS may stop doing.

### ios-client::REQ-002 Sending

- ios-client::REQ-002/AC-01: A conversation sends texts, photos and videos from the photo library, and files from the Files app, several at a time.
- ios-client::REQ-002/AC-02: Photos and videos go out in the compatible formats iOS converts to (JPEG, H.264), not HEIC or HEVC.
- ios-client::REQ-002/AC-03: A text longer than 32 KiB in UTF-8 is sent as a `.txt` file.
- ios-client::REQ-002/AC-04: Sends to one device go out one after another, in the order they were made.
- ios-client::REQ-002/AC-05: A message shows its progress and its result, with the reason when it failed. One that failed or was declined offers 重新发送 / Send again.

### ios-client::REQ-003 Receiving

- ios-client::REQ-003/AC-01: Texts are accepted always. Files are asked about, wherever the user is in the app, with the sender, the number of files, their size and the first three names. Without an answer in 5 minutes the request expires.
- ios-client::REQ-003/AC-02: With 自动接收文件 / Accept files automatically on (off by default), files are not asked about.
- ios-client::REQ-003/AC-03: Received files are in the app's folder in the Files app. A taken name gets ` (1)`, ` (2)` and so on. A file whose SHA-256 differs from the sender's is not kept.
- ios-client::REQ-003/AC-04: Tapping a received file opens its preview; a long press offers the system's share sheet.

### ios-client::REQ-004 Only while open

- ios-client::REQ-004/AC-01: The app is on the network only while it is in front. A transfer in progress when the user leaves continues for as long as iOS allows, and then fails.
- ios-client::REQ-004/AC-02: The screen does not lock by itself during a transfer.

### ios-client::REQ-005 Language and appearance

- ios-client::REQ-005/AC-01: The interface is in Simplified Chinese or English, following iOS's language setting, and in English for every other language, Traditional Chinese included.
- ios-client::REQ-005/AC-02: Light and dark follow iOS.

### ios-client::REQ-006 What the phone keeps

- ios-client::REQ-006/AC-01: The phone keeps the identity computers know it by, the fingerprint of its certificate ([ADR-0002](../adr/0002-fingerprint-as-device-identity.md)), across restarts and updates of the app.
- ios-client::REQ-006/AC-02: Conversations are kept across restarts, until the device is removed (ios-client::REQ-001/AC-06).
- ios-client::REQ-006/AC-03: A device in the list shows the number of messages received from it since its conversation was last open; opening the conversation clears it.

## Failure Modes and Boundaries

- The Local Network permission is denied: adding a device and sending say so and name the setting that allows it.
- The phone is on no Wi-Fi, wired or hotspot network: an address that cannot be reached, in adding a device or in sending, is reported as 手机没有连接 Wi-Fi / This phone isn't connected to Wi-Fi. A cable to a Mac does not count as a network.
- Another app holds port 53317: the next free port is used and is the one stated to peers.
- The computer's certificate is not the saved one: nothing is sent, and the message fails with 证书不匹配 / Certificate mismatch.
- The app is closed during a transfer: at the next start the message shows as failed, and a request that had no answer as expired.

## Out of Scope

- Receiving in the background: iOS suspends the app and its sockets.
- Scanning the subnet for devices: ADR-0005.
- Screenshots, device aliases, and choosing the receive folder.
- The App Store: the app is installed from Xcode onto the owner's iPhone.
