# Electron security baseline

> Related: the quarantine of received files (electron-security::REQ-001) is user-visible and also stated in [transfer-chat](transfer-chat.md) · ADR-0024 (launch inputs) · ADR-0025 · [ops/electron-security.md](../ops/electron-security.md) (the ledger)

## Problem Statement

Transfer shows what other devices on the LAN send it, and it runs with what the user granted it. Its windows must therefore only ever hold Transfer's own pages: a page that is not Transfer's must never reach Transfer's API, the user's permissions or a less restricted process. And a file another device sent must be treated by macOS as what it is — a file from somewhere else — when the user opens it.

## Solution

Every window runs only Transfer's own pages, sandboxed, and nothing can navigate it elsewhere, open a new window or attach a webview. The main process answers IPC only from Transfer's own main frames, and grants a page no permission except writing to the clipboard from Transfer's own pages. On macOS every received file carries the quarantine attribute, as a browser download or AirDrop does. Another device's images are decoded apart from the windows, under limits of time and memory. Each item of the Electron security checklist is recorded with its status in a ledger.

## Functional Requirements

### electron-security::REQ-001 Received files are quarantined on macOS

Applies to: every file Transfer receives from another device, on macOS (the Developer ID and the Mac App Store builds).

- electron-security::REQ-001/AC-01: A received file carries the `com.apple.quarantine` attribute, naming Transfer as the agent, from the moment it appears under its final name.
- electron-security::REQ-001/AC-02: Opening a received app or script — through Transfer or from Finder — gets macOS's first-launch check, as a downloaded one would; a document opens as before.
- electron-security::REQ-001/AC-03: A file whose attribute cannot be set (for example on a volume that keeps no extended attributes) is still received and kept; the failure is logged, not shown.
- electron-security::REQ-001/AC-04: On other platforms received files are written as before.

## Constraints

### electron-security::CON-001 Only Transfer's own pages, in every window (direct acceptance)

Applies to: every web contents Transfer creates — the main window, the screenshot overlay, the windows that dim the other screens during a screenshot, the page that decodes images (electron-security::CON-007), and any created later. A navigation of a main frame or of any frame to an origin other than Transfer's own (`app://bundle` in a packaged build; the development server's origin in a run from source), whoever starts it — a link, a script, a dropped file or link — is cancelled; a request for a new window is denied; a webview is never attached. Origins are compared after parsing, never by string prefix.

### electron-security::CON-002 Dropping onto a window does nothing outside the drop target

Applies to: every window. A file dropped anywhere on a window other than the open chat's message list, and a link or text dropped anywhere other than a text field, is ignored: the window stays where it is and nothing is sent. Dropping files on the message list sends them, and dropping text or a link into a text field (any field the user types into, such as the chat's input or the screenshot overlay's text tool) inserts it, as before.

### electron-security::CON-003 IPC answers only Transfer's own main frames

- electron-security::CON-003/AC-01: Every handler the main process registers for the renderer goes through one check; none is registered without it.
- electron-security::CON-003/AC-02: A call whose sending frame is not a main frame on Transfer's own origin is refused with an error, and its handler does not run.

### electron-security::CON-004 Permissions (direct acceptance)

Applies to: the default session. A page is granted writing to the clipboard when it is one of Transfer's own pages (the screenshot overlay copies a picked colour); every other permission request and permission check is denied.

### electron-security::CON-005 Sandboxed renderers (direct acceptance)

Applies to: every window and the page that decodes images (electron-security::CON-007). Their renderers run sandboxed (the dimming windows already were, by default), and the preload uses only what a sandboxed preload may.

### electron-security::CON-006 A ledger of the checklist (direct acceptance)

`docs/ops/electron-security.md` lists every item of electron-scaffold's security checklist with Transfer's status, the evidence or test that holds it, and, for an item not done, why. It is updated whenever the conditions the checklist names for a new pass occur (window, session, protocol or IPC configuration, a new launch input, an Electron major upgrade, a new packaging platform, new content rendered from elsewhere).

### electron-security::CON-007 Images are decoded apart from the windows, within limits

Applies to: the thumbnail, the full-size view and the copy of every image in a conversation.

- electron-security::CON-007/AC-01: An image is decoded in a page that belongs to no window and has no access to Transfer's API, except a HEIC (electron-security::CON-007/AC-02) and what electron-security::CON-007/AC-05 leaves to the window and electron-security::CON-007/AC-06 to the app's own process. The page's session is kept in memory and refuses every permission. It loads the image and nothing else: nothing an SVG refers to is fetched, and no script in one runs. An SVG file itself is never loaded in a window, only the picture drawn from it.
- electron-security::CON-007/AC-02: The page's work is done in a process that no window needs. It draws in its own process and not in the GPU process. A HEIC is converted to a PNG or a JPEG by the system's `sips`, in a process of its own.
- electron-security::CON-007/AC-03: Decoding takes at most 1 GB of memory in all, the file that is decoded included, or a quarter of the computer's memory where that is less. Images are therefore decoded one at a time, whatever decodes them. The process of electron-security::CON-007/AC-02 is ended when it goes over the limit, and when a thumbnail takes longer than 10 seconds or the full size, which the user asked for by a click or a copy, longer than 30. In the Mac App Store build the memory of a HEIC's conversion is limited by its pixels only.
- electron-security::CON-007/AC-04: Quitting Transfer ends the conversion of a HEIC and removes what it has written.
- electron-security::CON-007/AC-05: The full-size view of an image that is neither an SVG nor a HEIC, in a file that holds at most 25 million pixels, is given the file itself, so that an animation plays. In a JPEG that holds several pictures, as an HDR photo does, the pixels of all of them count. Every other is given as a still picture, scaled down to 25 million pixels when it has more. The view opens only from a thumbnail, which was made within the limits of electron-security::CON-007/AC-03.
- electron-security::CON-007/AC-06: An image of more than 55.3 million pixels on macOS, or 50.5 million on Windows, is copied scaled down to that number. A PNG or a JPEG of at most that many is decoded for a copy in the app's own process, which cannot be ended, as what `sips` makes of a HEIC always is; a PNG or a JPEG that cannot be decoded there is drawn by the page.
- electron-security::CON-007/AC-07: An image of more than 111.8 million pixels, an SVG excepted, or in a file of more than 128 MB is not decoded. The pixels are those the file stores, of an animation those of one frame: a size that the metadata of a PNG or a JPEG gives beside them does not count. These two numbers and those of electron-security::CON-007/AC-06 are for a limit of 1 GB and shrink with it.

### electron-security::CON-008 What another device named is never read as a command (direct acceptance)

Applies to: every program of the operating system that Transfer starts. A path, whose file name another device may have chosen, reaches the program as one whole argument or as an environment variable; it is never part of a command line or of a script.

## Failure modes and boundaries

### Content from another device

- A text message, a file name or a device alias that looks like HTML, a script or a URL: shown as text; nothing in it becomes clickable or runs.
- An image: shown in an `<img>`; it runs nothing and loads nothing. An SVG: electron-security::CON-007.
- An image made to keep its decoder busy, to take all of the memory or to break it: the message shows its file row ([transfer-chat::REQ-019/AC-04](transfer-chat.md)), and the window and the computer stay usable (electron-security::CON-007).
- A received HTML file dropped anywhere outside the message list, or a link dropped anywhere outside a text field: nothing happens (electron-security::CON-002); were a navigation to start anyway, it is cancelled (electron-security::CON-001).
- Text or a link dragged into a text field: inserted as text; a file dragged onto a text field: ignored like any other stray drop (electron-security::CON-002).
- A received app, script or disk image opened later: macOS's first-launch check applies (electron-security::REQ-001/AC-02).
- A received file on a volume without extended attributes: received and kept; the quarantine is missing and logged (electron-security::REQ-001/AC-03).
- Two files received at once, or a transfer cancelled midway: each finished file is quarantined before it appears; a partial file never appears under a final name.

### The app itself

- Transfer's own page navigating within itself (the `app://` entry pages): allowed. A run from source loading the development server: allowed, by its origin.
- `window.open`, a `target="_blank"` link, a webview created by script: denied (electron-security::CON-001).
- A subframe on Transfer's own origin calling IPC: refused — Transfer has no subframes, so a frame is never a legitimate caller (electron-security::CON-003/AC-02).
- The overlay copying a picked colour: allowed; asking for the camera, the microphone, notifications, geolocation or anything else: denied (electron-security::CON-004).
- Screen capture for the screenshot is taken in the main process and needs no page permission.

## Implementation Decisions

- The origin rule is one pure function shared by the navigation guard, the window-open handler, the IPC check and the permission handler: given a URL and whether the build is packaged (and the development server's URL from source), it says whether the URL is Transfer's own. It parses the URL and compares origins.
- The navigation guard hangs off the app's `web-contents-created` event, so it covers every web contents, including ones created later; it handles `will-navigate`, `will-frame-navigate`, `will-attach-webview` and sets the window-open handler.
- Transfer's two pages prevent `dragover` and `drop` at the document level, except for a drag that carries no files over a text field, whose default inserts the text; the message list keeps its own handler for sending files. Which drags keep their default is one pure function of the drag's data types and the target's kind. The dimming windows' page has no script; a drop on one is held by the navigation guard alone.
- Every IPC handler is registered through one wrapper, which hands Electron the handler wrapped in the sender check; the check is a pure function that refuses a call before the handler runs. Static checks keep every way of registering for a page's messages (`ipcMain`, a web contents' `ipc` object, its IPC message events) out of the rest of the main process, and require each registration in the wrapper's own module to go through the check.
- The quarantine is applied to the partial file, after it is complete and its hash checked, and before it is renamed to its final name, by the system's `xattr` tool; the value names Transfer and a fresh event identifier, in the form browsers use.

## Testing Decisions

- The origin rule, the permission decision, the IPC sender decision, the check around each IPC handler and the rule for which drags keep their default are pure functions with unit tests: over their bypass vectors (an origin that only starts like Transfer's, another scheme, a different host or port, userinfo, mixed case, unparsable input), and, for the check, that a refused call — a subframe, another page, a frame that is gone — never runs its handler.
- The wiring is held by e2e cases in quiet instances from source: a navigation away from Transfer's page is cancelled and the page keeps working; a new window is denied; a drop outside any drop target is taken by the page while a drop target still receives one; text dragged onto a text field keeps its default while a file dragged onto it is taken, in the main page and in the screenshot overlay's page (loaded into a window of its own); clipboard writing is allowed while a permission request and a permission check are denied; a page that is not Transfer's, loaded with Transfer's preload into a window of its own, gets an error from IPC; the main window runs sandboxed. That the screenshot overlay still copies a colour and works sandboxed is checked by hand on a production build.
- Static checks hold what has no runtime trigger: no window switches its sandbox off or Node integration on; no IPC registration bypasses the wrapper; Transfer's own renderer code has no raw-markup or embedding sink.
- The quarantine value is a pure function with unit tests. That the step runs on the complete partial file before the rename, and that a cancelled or corrupted transfer leaves nothing behind, are unit tests of the receive step. The attribute on a received file is held by the transfer integration test on macOS. That a file carrying Transfer's value gets the first-launch check is checked by hand: a script and a document carrying it, opened beside an unquarantined copy. The Mac App Store build, where a sandboxed app runs the tool, is not measured by any test; it is checked by hand on a received file before a Mac App Store submission.
- An unhandled drop's own navigation is not measured: it needs a real drag on screen. The two layers that stop it do not depend on it.

## Out of Scope

- Windows' equivalent of quarantine (the Mark of the Web on received files).
- A CSP delivered by response headers for the windows' pages: they carry one in a `<meta>` element, and no page from elsewhere is ever loaded.
- Launch inputs and fuses: electron-security is the general baseline; launch inputs are [mac-distribution](mac-distribution.md) mac-distribution::CON-006 and mac-distribution::CON-007.

## Further Notes

- The checklist itself, with its criteria and versions, is electron-scaffold's `electron-security.md`; the ledger records Transfer's state against it, not the criteria.
