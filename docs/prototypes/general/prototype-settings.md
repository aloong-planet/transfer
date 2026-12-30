# Settings dialog

## Question

Does the settings dialog read clearly at a glance, with every setting on one page and none of them waiting for a Save button? It has to hold up in each state its parts can be in:

- **Receive folder**, a row in the Receiving group: default, chosen by the user, just changed (a one-time note below the group), and unusable (a notice below the group, waiting to be dismissed).
- **Screenshot shortcut**, a row in the General group: set, waiting for the new keys, a key that needs a modifier, and one that the system refused. The words about it stand under the row's name.
- **Updates**, the last group: the switch for automatic checks with a grey line on how an update is installed, and the version row with one action (Check Now, or Install Now once an update is downloaded) and the outcome after the version number. The states are nothing checked, checking, up to date, a failed check, downloading, ready, installing and a failed install. A copy that does not update itself (from the App Store, or run from source) shows its version and says why, and offers nothing.

The dialog fits the app's window at its default and at its smallest size without scrolling. With a notice or a note it can be taller; then the title and the close button stay in place and the groups scroll. When the app opens the dialog to report on an update, it opens scrolled to the Updates group; choosing an update state in the demo bar shows that position.

The sidebar and conversation behind the dialog are context only; the mask dims and blurs them.

## Structure basis

- The user chose this direction from three drawn at full size: one page of grouped boxes with a coloured icon before each row. The other two were categories at the left with one pane at a time, and a settings page in place of the conversation. One page keeps every setting in view, and the dialog's 560 leave room in the main window at its narrowest.
- The dialog's ground is grey and each box is white on it, under a heading in the body text's colour. In a box every row has its icon and name, with an optional grey line under the name, on the left and its control on the right, so the controls line up along the right edge. The line between two rows starts where the names start.
- The icon tiles tell the rows apart at a glance. Violet, green and blue are the phone app's; amber, indigo, teal and slate are of the same strength. Every tile is dark enough for a white icon, so one set serves both light and dark. The icons are Lucide's.
- There are three groups: Receiving (auto-accept, its size limit, the receive folder), General (the screenshot shortcut, how long offline devices are kept, the language) and Updates. The size limit only matters while auto-accept is on, so it has no icon of its own and is greyed out while auto-accept is off.
- The user chose to have no Cancel and Save: every setting takes effect as soon as it is changed. The size limit does so when its field is left, on Enter, or when the dialog closes, not at each digit. What is on or off is therefore a switch, not a checkbox. The button at the top right, a click outside the dialog and Esc close it.
- The settings are the app's. The names are shorter so that each fits a row: what the app writes in brackets after a name is the grey line under it, and a name drops its trailing colon. The lines under Keep offline devices and Check for updates automatically are cut to one line each.
- The confirmation asked when an update is installed while a file has not finished transferring is the one drawn on the main window's page.

## Demo scaffolding

Not part of the design; do not implement.

- A floating "Demo ·" bar (the shared demo bar, which can be dragged or collapsed) has these groups. In the app nothing of the kind exists; each state follows from the thing itself.
  - Receive folder: Default, Chosen by the user, Just changed, No longer valid. It follows the stored folder and whether it is available.
  - Shortcut: Set, Being changed, Key not enough, Taken. It follows the keys pressed and what the system answers; the box itself can be clicked and typed into as well.
  - App update (Not checked, Checking, Up to date, Check failed) and Update found (Downloading, Ready, Installing, Install failed): one choice between the two groups. They follow the check, the download and the install.
  - This copy: Downloaded, App Store, Run from source. It follows how the app was installed.
  - Files: None in progress, Being transferred. While files are in progress, Install Now asks first.
  - Window: Default size, Smallest size. It is the size of the app's window, drawn without its title bar.
- The space around the app window is page chrome.
- The Language select writes the interface language to the gallery's shared settings, so every other prototype page follows it. The page shows the language in effect; "Follow System" stays selectable, and the page never simulates a system language. The mode (light or dark) comes from the gallery's settings; this page has no control for it.
