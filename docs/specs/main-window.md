# Main window

> Related: [screenshot](screenshot.md) · [language](language.md) (the menu's words) · [app-update](app-update.md) (what else opens the main window)

## Problem Statement
A user who closes Transfer's window needs to be able to rely on what that does to the app, and on a way to open the window again.

## Solution
Closing the main window follows the habit of each system: on macOS the app stays and the Dock brings the window back, on Windows the app quits.

## Functional Requirements

### main-window::REQ-001 Closing the main window

- main-window::REQ-001/AC-01: On macOS, the app keeps running when its main window is closed, and a click on its Dock icon opens the main window again.
- main-window::REQ-001/AC-02: On Windows, closing the main window quits the app, exactly as 退出 / Exit in the menu ([language::REQ-003/AC-05](language.md)) does. Starting the app again opens the main window.
- main-window::REQ-001/AC-03: main-window::REQ-001/AC-01 and main-window::REQ-001/AC-02 hold whether or not a screenshot has been taken since the app started.
