# Transfer

[简体中文](README.md) | **English**

> Cross-platform (macOS / Windows, plus an iPhone app) LAN tool: **file/text transfer + chat + screenshot annotation**, all in one.
> Direct LAN connection, **no server, no account, no cloud**. The desktop app is built on Electron + TypeScript and the iPhone app on Swift; discovery and transfer are compatible with the [LocalSend protocol v2](https://github.com/localsend/protocol).

![Transfer main window: chat-style file and text transfer](docs/img/introduction.png)

---

## What is this

Two computers on the same Wi-Fi / LAN just open Transfer and **automatically discover each other**, then send files, text, and screenshots to one another like a chat — without going through any relay server. Data stays within the local network.

Good for:

- Moving files between two computers at hand (your own Mac + Windows) without a USB stick or cloud drive.
- Quickly sending a file or a snippet of text to a colleague on the same network.
- Taking a screenshot, annotating it, and sending it to the person you're chatting with in one click.

## Key features

| Feature | Description |
|------|------|
| **Auto discovery** | UDP multicast + subnet broadcast dual channels, zero config; devices on the same network appear in the list automatically. Compatible with the official LocalSend client's discovery broadcast. |
| **File transfer** | Pick files to send; the receiver confirms via a **dialog/bubble** before they land on disk; supports sending multiple files at once (parallel transfer) with built-in **SHA-256 integrity check**. |
| **Text messages** | Send text directly, shown instantly like an IM. |
| **Chat-style UI** | Text and files are unified into a message-bubble stream with local **SQLite history persistence**; unread badges + system-level new-message alerts (macOS Dock number badge / Windows taskbar flash). |
| **Screenshot annotation** | Global shortcut (default **F1**, customizable) to select a screenshot region, with a full annotation toolkit (rectangle / ellipse / arrow / pen / text / number / mosaic / gaussian blur, etc.) + a color-picker magnifier, and three outputs: **send to current chat / copy to clipboard / save to file**; the chat input area also has a screenshot button and supports **pasting images to send directly**. |
| **Auto-accept** | Optional: files below a size threshold are accepted automatically (text messages are always auto-accepted; by default all files require confirmation). |
| **Multi-language (follows system)** | The UI supports Chinese / English, showing automatically **according to the system language** by default, and can also be switched manually in Settings — switching takes effect instantly, no restart needed. Covers the main window, the menu bar, the screenshot annotation toolbar, and the dialogs the app opens. |
| **App updates** | Asks GitHub Releases for a newer version at launch and every 24 hours, downloads it in the background, and installs it when you click the button at the top of the sidebar, or when you quit; automatic checks can be turned off in Settings. The App Store version is updated by the App Store, and the Windows portable edition does not update itself yet. |

> **Security note**: Transfers run over **HTTPS** (self-signed certificate + fingerprint TOFU pinning), which prevents passive eavesdropping. But device fingerprints are broadcast over plaintext UDP, so **an active attacker on the same subnet can impersonate the peer** (same-level limitation as official LocalSend) — **the confirmation dialog before receiving is the human line of defense against impersonation**. Use it on a **trusted LAN**; sending sensitive content over public Wi-Fi is not recommended.

> **Known limitation · VPN / full tunnel blocks direct LAN connection**: Transfer relies on **connecting directly to the peer's LAN IP** (HTTPS) to send and receive messages. If **either side enables a VPN full-tunnel mode** (e.g. the default config of enterprise VPNs like F5 BIG-IP Edge Client), the OS routes traffic destined for LAN IPs into the VPN tunnel too, so the direct connection to the peer gets "hijacked" into the tunnel and can't be delivered — the symptom is **you can see the other device in the list, but messages won't send** (the send will fail after about 10 seconds with "Connection timed out"). Fixes: **temporarily turn off the VPN**, or enable **Split Tunnel / Local Subnet Access** in the VPN client to allow the LAN subnet through. This is a limitation of the peer's network environment, not something Transfer can work around.

## How it works

```
┌──────── Device A ────────┐                      ┌──────── Device B ────────┐
│  Electron App            │   UDP multicast      │            Electron App  │
│  ┌────────────┐          │  224.0.0.167:53317   │          ┌────────────┐  │
│  │ Discovery  │◄─────────┼── + subnet broadcast ┼─────────►│ Discovery  │  │
│  │  (dgram)   │          │                      │          │  (dgram)   │  │
│  └────────────┘          │                      │          └────────────┘  │
│  ┌────────────┐          │       HTTPS :53317   │          ┌────────────┐  │
│  │  Fastify   │◄─────────┼── prepare-upload ────┼─────────►│  Fastify   │  │
│  │  (HTTPS)   │          │   / upload / cancel  │          │  (HTTPS)   │  │
│  └────────────┘          │                      │          └────────────┘  │
└──────────────────────────┘                      └──────────────────────────┘
```

- **Discovery**: each device periodically sends announce packets (UDP multicast `224.0.0.167:53317` + per-interface subnet broadcast); on receipt it responds with an HTTP directed register. Own packets are filtered out by `fingerprint`.
- **Transfer**: follows the LocalSend v2 handshake over **HTTPS** (self-signed certificate + fingerprint TOFU pinning) — `prepare-upload` (negotiate + confirm) → `upload` (raw binary streamed to disk, can be parallel) → SHA-256 verification on completion. Text of up to 32 KiB goes in the `preview` field of `prepare-upload` and does not use `upload`; longer text is written to a `.txt` file and sent through `upload` like any other file.
- **Process split**: the main process handles all networking / file / system capabilities; the renderer only does UI and communicates via restricted IPC through `contextBridge`.

See [`docs/specs/`](docs/specs/) for each feature's behaviour and boundaries, [`docs/adr/`](docs/adr/) for architecture decisions, and [`docs/DESIGN.md`](docs/DESIGN.md) for the detailed design.

## Tech stack

- **Electron 35** + **TypeScript** + **React 18**
- iPhone app: native **Swift** + **SwiftUI**, no third-party dependencies (`ios/`)
- **electron-vite** build (main window + screenshot overlay multi-entry)
- Discovery: Node's built-in **`dgram`** (native UDP multicast, not mDNS)
- Transfer: **Fastify (HTTPS)** + **`node:https` client** (self-signed cert + fingerprint pinning; `upload` uses `addContentTypeParser` to pipe `request.raw` straight to disk, never into memory)
- Certificate: **`selfsigned`** (pure JS, EC P-256 self-signed)
- History storage: **`node:sqlite`** (built into Electron 35, zero native dependencies)
- Package manager: **pnpm**

## Development

Prerequisites: Node 22.16+ (needs built-in `node:sqlite`), pnpm 9.

```bash
pnpm install

pnpm dev          # dev mode (HMR)
pnpm typecheck    # type check
pnpm test         # run tests (vitest, plus the node:test tests of the packaging script and of the site-assets command)
pnpm e2e          # end-to-end tests (Playwright drives a real Electron; does not disturb a running instance)
pnpm test:ios     # iPhone app tests in a simulator (needs Xcode; with test:ios-interop, see docs/ops/ios-build.md)
pnpm build        # build
```

> To test "two devices" transferring on one machine: start two instances with different `userData` directories / different fingerprints (to avoid same-fingerprint self-detection). See DESIGN §9.

## Packaging

```bash
pnpm dist:mac:local    # macOS local packaging: arm64 / x64 / universal DMGs, Developer ID signed, not notarized
pnpm dist:mac:release  # macOS release packaging: signed, and each .app and DMG notarized (needs Developer ID and Apple credentials)
pnpm dist:win          # Windows (NSIS installer + portable)
```

macOS packaging needs the Developer ID certificate and fails without it; there is no unsigned macOS build. CI (GitHub Actions, `.github/workflows/build.yml`) builds macOS / Windows artifacts when a tag is pushed (or manually triggered). The tag must be the version in `package.json`; formal releases and prereleases are both notarized, and the GitHub release becomes public in one step once both platforms are packaged. Details: [docs/ops/mac-signing.md](docs/ops/mac-signing.md).

> Windows builds are unsigned and show a one-time system security prompt on first open on another machine — this is normal. A locally packaged macOS build is not notarized, so once it reaches another machine by a route that sets the quarantine attribute (a download, AirDrop), Gatekeeper blocks its first launch; use the release packaging to distribute.

## Project status

- ✅ LAN discovery, file/text transfer, SHA-256 verification, parallel transfer, resumable transfer
- ✅ Chat-style UI, SQLite history, unread alerts, auto-accept
- ✅ Screenshot + full annotation + three outputs, custom shortcut, paste-to-send
- ✅ HTTPS encrypted transfer (self-signed cert + fingerprint TOFU pinning)
- ✅ Multi-language UI (Chinese / English), follows system or switch manually
- ✅ iPhone app: texts, photos and files to and from the desktop (built and installed from source, see [docs/ops/ios-build.md](docs/ops/ios-build.md))
- 🚧 Planned: PIN protection / out-of-band fingerprint verification, full interop with third-party LocalSend apps, transfer history cleanup, notes (Markdown)

## Directory structure

```
src/
  main/          # main process: discovery / transfer / screenshot / chat service / SQLite / IPC
    discovery/   # UDP multicast + broadcast, device table
    transfer/    # Fastify server/client, session state machine, disk writes
    db/          # node:sqlite message table
    screenshot-service.ts
  preload/       # contextBridge restricted API
  renderer/      # React UI (main chat window + screenshot overlay)
  shared/        # shared across all three: protocol constants / types / IPC definitions / pure logic
ios/             # the iPhone app (Xcode project, Swift)
docs/            # design docs and per-topic records
```

## License

[MIT](LICENSE) © loong_zhou
