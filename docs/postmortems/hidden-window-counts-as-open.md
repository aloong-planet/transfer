# A hidden window still counts: closing the main window left the app without a way back

> Found on 2026-12-22 by reading the code, then reproduced. The behaviour now required is in [specs/main-window.md](../specs/main-window.md).

## Symptom

Only once a screenshot had been taken in the same run:

- **macOS**: with the main window closed, a click on the Dock icon did nothing.
- **Windows**: closing the main window left the app running without a window, and starting it again did nothing. A downloaded update that waits for the app to quit waited too. Only ending the process helped.

## Root cause

Both handlers were Electron's textbook ones, and both ask whether the app has any window:

- `activate` opened a window when `BrowserWindow.getAllWindows().length === 0`.
- `window-all-closed` quit the app off macOS.

The capture's window is created at the first capture and then only hidden (ADR-0009). A hidden window is in `getAllWindows()`, and `window-all-closed` waits for it, so from the first capture on neither condition could come true.

## Why nothing caught it

- Before a first capture both handlers are right, and no test had ever taken one: a capture was thought to need a recording of the real screen. Replacing `desktopCapturer.getSources`, the permission query and the windows' `show` at Electron's boundary is enough to run the real capture in a quiet instance (`e2e/main-window.spec.ts`).
- The decision to keep the window was weighed for speed and for the state the window has to follow, not for what counts windows.

## What to do

- Ask the main window itself (`mainWindow`, its `closed` event), never the number of windows.
- Keep a `window-all-closed` listener even when it does nothing: without one Electron quits when the last window closes, on macOS too. A test that takes a screenshot first cannot notice its loss, because the hidden window keeps the event away; the case without a screenshot does.
- Hold back every quit that comes while the clean-up of the first one runs. The `before-quit` handler used to let the second one through, so choosing Exit and then closing the window ended the app before the message database was closed.

## Dead ends

- Destroying the capture's window together with the main one: on macOS the shortcut still works without the main window and creates it again, and the fault is back.
- Waiting in a test for Playwright's `close` event of the page before emitting `activate`: it can come before the main process has handled the window's `closed`, and the case then fails on correct code. Wait for `closed` in the main process.
