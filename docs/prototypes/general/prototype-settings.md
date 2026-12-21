# Settings dialog

## Question

Two parts of the settings dialog, each in every state it can be in:

- **Updates**, a new section at the end: the switch for automatic checks with one line on how an update is installed, the current version, and one action (Check Now, or Install Now once an update is downloaded) with its result beside it. Does it read as part of the dialog while nothing was checked, while checking, up to date, after a failed check, while downloading, ready, installing and after a failed install; and in a copy that does not update itself (from the App Store, or run from source), which offers nothing and says why?
- **Receive folder**, in the Storage section: the path row, the "Change…" and "Reset to Default" links, a notice for a folder that has become unusable, and a one-time note after the folder is changed. Does it fit in each of its four states: default, chosen by the user, just changed, and unusable with the notice waiting to be dismissed?

With the Updates section the dialog is taller than the app's window, at its default size too. The title and the Cancel and Save buttons stay in place and the rows between them scroll. When the app opens the dialog to report on an update, it opens scrolled to the Updates section; choosing an update state in the demo bar shows that position.

The sidebar and conversation behind the dialog are context only; the mask dims and blurs them.

## Structure basis

- The dialog and its other sections are drawn from the settings dialog as the app has it: a minimal row layout, labels with a colon at content width, dropdowns rather than segmented controls, and the icon button at the far right of the storage row.
- The Updates section holds what Agentshed's settings page holds, laid out as the dialog's own rows are: a checkbox row with a hint, as in the Receiving and Device Discovery sections, and a value row with its text links below it, as in the Storage section. The user chose this content and the reporting of outcomes on the version row.
- The confirmation asked when an update is installed while a file has not finished transferring is the one drawn on the main window's page.

## Demo scaffolding

Not part of the design; do not implement.

- A floating "Demo ·" bar (the shared demo bar, which can be dragged or collapsed) has these groups. In the app nothing of the kind exists; each state follows from the thing itself.
  - Receive folder: Default, Chosen by the user, Just changed, No longer valid. It follows the stored folder and whether it is available.
  - App update (Not checked, Checking, Up to date, Check failed) and Update found (Downloading, Ready, Installing, Install failed): one choice between the two groups. They follow the check, the download and the install.
  - This copy: Downloaded, App Store, Run from source. It follows how the app was installed.
  - Files: None in progress, Being transferred. While files are in progress, Install Now asks first.
  - Window: Default size, Smallest size. It is the size of the app's window.
- The space around the app window is page chrome.
- The Language select writes the interface language to the gallery's shared settings, so every other prototype page follows it. The page shows the language in effect; "Follow System" stays selectable, and the page never simulates a system language. The mode (light or dark) comes from the gallery's settings; this page has no control for it.
