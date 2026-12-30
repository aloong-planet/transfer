# Settings dialog

> Related, for what each setting does: [transfer-chat::REQ-008](transfer-chat.md) (auto-accept) · [receive-dir](receive-dir.md) (the receive folder) · [screenshot::REQ-001](screenshot.md) (the screenshot shortcut) · [discovery::REQ-002](discovery.md) (how long offline devices are kept) · [language](language.md) · [app-update::REQ-003](app-update.md) (updates)

## Problem Statement
The settings belong to different features. The user needs to find all of them in one place, and to know whether what they changed is in force.

## Solution
One dialog over the main window shows every setting on one page, and a change needs no further step.

## Functional Requirements

### settings::REQ-001 One page of rows

- settings::REQ-001/AC-01: The button 设置 / Settings at the top of the device list opens the dialog 设置 / Settings over the main window.
- settings::REQ-001/AC-02: The settings stand in three groups. From the top they are 接收 / Receiving, with auto-accept, its size limit and the receive folder; 通用 / General, with the screenshot shortcut, how long offline devices are kept and the language; and 更新 / Updates.
- settings::REQ-001/AC-03: Each setting is one row, with its name at the left, a line of explanation under the name where the setting has one, and its control at the right.
- settings::REQ-001/AC-04: In the smallest window the app allows on macOS, all rows are visible without scrolling unless a notice stands among them. What happens when they do not fit is app-update::REQ-003/AC-05 ([app-update](app-update.md)).

### settings::REQ-002 A change takes effect at once (direct acceptance)

Every setting takes effect, and is saved, as soon as it is changed; for the auto-accept size limit transfer-chat::REQ-008/AC-03 ([transfer-chat](transfer-chat.md)) says when that is. The dialog has no button to save or to cancel, and closing it takes nothing back.

### settings::REQ-003 Closing the dialog

- settings::REQ-003/AC-01: The button 关闭 / Close at the top right, a click outside the dialog, and Esc close it.
- settings::REQ-003/AC-02: Esc does not close it while the shortcut's row waits for a combination (screenshot::REQ-001/AC-02, [screenshot](screenshot.md)) or while the confirmation of an install (app-update::REQ-002/AC-02, [app-update](app-update.md)) lies over it.
- settings::REQ-003/AC-03: A picture shown in full size under the dialog stays open when Esc closes the dialog.
