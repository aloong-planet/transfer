# App updates

> Related: [ADR-0030](../adr/0030-app-updates-from-github-releases.md) (app updates) · [ADR-0024](../adr/0024-packaged-build-refuses-launch-inputs.md) (launch inputs) · [mac-distribution](mac-distribution.md) (what a release carries) · CONTEXT: **应用更新(app update)**, **更新包**

## Problem Statement

An installed copy of Transfer cannot learn by itself that a newer version exists, so users stay on whatever they first downloaded. Transfer promises to work without a server, so looking for a new version has to be something the user can turn off, and it must not get in the way of what they are sending or receiving.

## Solution

Transfer looks for a newer version on GitHub Releases while a switch in Settings, on by default, allows it, and downloads what it finds in the background. A small button at the top of the sidebar shows the update on its way and, once it is downloaded, installs it on a click; an update nobody clicks is installed when the app quits. The user can also check by hand and is always told the outcome. The App Store version is updated by the App Store, and a run from source never checks.

## User Stories

### app-update::US-001 Stay current without looking for new versions

As a user, I want a newer version to reach me on its own and wait until I am ready, so that I stay current without visiting the website and without being interrupted.

- app-update::US-001/AC-01: At launch the app makes one automatic update check. When it finds an app update, the download starts in the background at once, with no prompt, and the update button (app-update::REQ-001) appears.
- app-update::US-001/AC-02: While the app stays open, it makes another automatic check every 24 hours.
- app-update::US-001/AC-03: Clicking the update button once the update is downloaded installs it and restarts the app into the new version, after the confirmation of app-update::REQ-002 when that applies.
- app-update::US-001/AC-04: An update that is downloaded and not installed is installed when the user next quits the app, with no confirmation and without starting the app again; the next launch runs the new version.
- app-update::US-001/AC-05: Until the user clicks to install, no dialog, notification or page change comes from an automatic check or its download.

### app-update::US-002 Keep the app from checking on its own

As a user who does not want Transfer to go online by itself, I want to turn automatic checks off, so that it contacts GitHub only when I ask.

- app-update::US-002/AC-01: With the switch off, the app makes no automatic check, neither at launch nor on the 24-hour timer.
- app-update::US-002/AC-02: Turning the switch off neither cancels a download under way nor discards an update already downloaded.
- app-update::US-002/AC-03: Turning the switch on starts no check. The next automatic check is that of the next launch or the next tick of the 24-hour timer.

### app-update::US-003 Check by hand and hear the outcome

As a user, whether or not automatic checks are on, I want to ask for a check and be told what it found, so that I know where I stand.

- app-update::US-003/AC-01: 立即检查 / Check Now in Settings makes a check and shows its outcome in the result line (app-update::REQ-004).
- app-update::US-003/AC-02: On macOS, 检查更新… / Check for Updates… in the application menu, directly below 关于 Transfer / About Transfer, opens Settings scrolled to the Updates section, opening the main window first when it is closed, and does there what 立即检查 / Check Now does.
- app-update::US-003/AC-03: A check by hand that finds an app update starts the download, as an automatic one does.
- app-update::US-003/AC-04: A check asked for while an update is downloading, downloaded or installing makes no request; the result line shows that state.
- app-update::US-003/AC-05: A check asked for while another check is running starts no second request; the result line shows the outcome of the one running.

### app-update::US-004 Be offered the releases of my channel

As a user, I want to be offered the kind of release I installed, so that I do not end up on a test version I did not choose, while a test version still gets its fixes.

- app-update::US-004/AC-01: An installation of a formal release is offered formal releases only.
- app-update::US-004/AC-02: An installation of a beta is offered newer betas and newer formal releases, never an alpha. An installation of an alpha is offered newer alphas, betas and formal releases.
- app-update::US-004/AC-03: The channel is that of the version running: a prerelease installation updated to a formal release is offered formal releases only.
- app-update::US-004/AC-04: No installation is offered a version older than the one it runs. Versions compare as semantic versions.

## Functional Requirements

### app-update::REQ-001 The update button

- app-update::REQ-001/AC-01: The button is the leftmost of the icons at the top of the sidebar, in a box of the same size as theirs, so that the theme and settings buttons keep their places when it comes and goes. It is there only while an update is downloading, downloaded or installing.
- app-update::REQ-001/AC-02: It is a filled circle in the accent colour with its glyph in the card colour: a ring showing the download's progress while downloading, a download icon once downloaded, and a turning circle while installing, which stands still under reduced motion. The colours hold in light and dark.
- app-update::REQ-001/AC-03: Its hover text, which is also its accessible name, is 正在下载更新 {percent}% / Downloading update {percent}%, 版本 {version} 已下载(点击安装并重启) / Version {version} is downloaded (click to install and restart), or 正在安装更新… / Installing update…. The percentage is a whole number from 0 to 100.
- app-update::REQ-001/AC-04: It can be clicked only once the update is downloaded.

### app-update::REQ-002 Installing asks first while a file has not finished

- app-update::REQ-002/AC-01: When the user clicks to install and any file, sent or received, has not finished, the app asks before it installs. A file has not finished while it is preparing, awaits acceptance on either side, is being transferred or waits for its connection (transfer-chat::REQ-012, [transfer-chat](transfer-chat.md)).
- app-update::REQ-002/AC-02: The confirmation is titled 安装更新会中断传输 / Installing will interrupt transfers and says 有文件还没传完。安装更新会重启 Transfer,这些文件会中断,需要重新发送。 / Some files have not finished transferring. Installing the update restarts Transfer and interrupts them; they will have to be sent again. Its buttons are 取消 / Cancel and 安装并重启 / Install and Restart; a click outside it counts as 取消 / Cancel.
- app-update::REQ-002/AC-03: 取消 / Cancel leaves the update downloaded and the files untouched.
- app-update::REQ-002/AC-04: With no such file, a click installs without asking.

### app-update::REQ-003 The Updates section in Settings

- app-update::REQ-003/AC-01: 更新 / Updates is the last section of Settings. Its first row is the checkbox 自动检查更新 / Check for updates automatically, with the hint 有新版本时在后台下载。下载完成后,点侧栏顶部的更新按钮安装并重启;不点则在退出时安装。 / New versions download in the background. When one is ready, click the update button at the top of the sidebar to install it and restart; otherwise it installs when you quit.
- app-update::REQ-003/AC-02: The checkbox is on in a fresh installation, takes effect at once without Save, and is kept across restarts; Cancel in Settings does not undo it.
- app-update::REQ-003/AC-03: Its second row shows 当前版本: / Current version: and the running version, with one action and the result line below. The action is 立即检查 / Check Now, unavailable while a check runs or an update downloads; once an update is downloaded it is 立即安装 / Install Now, unavailable while it installs.
- app-update::REQ-003/AC-04: 立即安装 / Install Now does what a click on the update button does (app-update::US-001/AC-03). Whichever is clicked, the update installs once.
- app-update::REQ-003/AC-05: When Settings is taller than the window, its title and its Cancel and Save buttons stay in place and the rows between them scroll.

### app-update::REQ-004 The result line

- app-update::REQ-004/AC-01: While a check asked for by hand runs, the line reads 正在检查… / Checking…. It then reads 已是最新版本 / You’re up to date or, in the danger colour, 检查更新失败 / Couldn’t check for updates.
- app-update::REQ-004/AC-02: While an update is downloading, downloaded or installing, whichever check found it, the line reads 发现新版本 {version},正在下载 / Version {version} is downloading, 版本 {version} 已下载,可以安装 / Version {version} is ready to install, or 正在安装更新… / Installing update…, in place of any earlier outcome.
- app-update::REQ-004/AC-03: With no update on its way the line shows the outcome of the last check by hand, or of a failed install (app-update::REQ-005/AC-03), whichever is later. Finding an update drops both, so after a failed background download the line is empty.
- app-update::REQ-004/AC-04: On the first run after the app's version went up, the line reads 已是最新版本 / You’re up to date until app-update::REQ-004/AC-01, AC-02 or AC-03 gives it something else to show.
- app-update::REQ-004/AC-05: The line survives closing and reopening Settings, follows a change of language, and does not survive a restart.

### app-update::REQ-005 Failures

- app-update::REQ-005/AC-01: A failed automatic check shows nothing.
- app-update::REQ-005/AC-02: A failed download, whichever check started it, shows nothing; the update button goes.
- app-update::REQ-005/AC-03: When an install the user clicked fails while the app is still running, the update button goes and the app opens Settings scrolled to the Updates section, where the line reads 无法安装更新 / Couldn’t install the update in the danger colour.
- app-update::REQ-005/AC-04: After any failure the next check, automatic or by hand, looks and downloads again.

### app-update::REQ-006 Copies that do not update themselves

Applies to: the Mac App Store version and a run from source.

- app-update::REQ-006/AC-01: They make no update check and contact GitHub for no update.
- app-update::REQ-006/AC-02: Their Updates section holds the current version and one line below it: 此版本由 App Store 更新。 / The App Store updates this version. or 从源码运行时不检查更新。 / Updates are not checked when running from source. It has no checkbox and no action, and the application menu has no 检查更新… / Check for Updates….

### app-update::REQ-007 The schedule

- app-update::REQ-007/AC-01: Each automatic check follows the switch as it stands at that moment. While an update is downloading, downloaded or installing, none is made.
- app-update::REQ-007/AC-02: A computer that slept through one or more ticks makes at most one automatic check on waking.

### app-update::REQ-008 What each edition installs

- app-update::REQ-008/AC-01: On macOS a Mac with Apple silicon gets the arm64 app and an Intel Mac the x64 one, whichever of the three downloads was installed: a universal installation becomes a single-architecture one with its first update.
- app-update::REQ-008/AC-02: The Windows installed edition is updated where it is installed, without the installer's pages.
- app-update::REQ-008/AC-03: The Windows portable edition is updated by replacing its own file, under the name and in the folder the user keeps it in; nothing else is left in that folder afterwards.

## Constraints

### app-update::CON-001 What the update sends out

Applies to: every copy that updates itself.

- app-update::CON-001/AC-01: The app contacts GitHub for an update check and for downloading the update it found, and for nothing else.
- app-update::CON-001/AC-02: The requests carry nothing that tells one installation from another beyond what any web request shows: the identifier electron-updater sends with them has the same fixed value in every installation.
- app-update::CON-001/AC-03: The published privacy policy (https://transfer.aloongplanet.com/privacy/ and its English page) describes these requests, the switch and the editions that make none, from before the first version that makes them is published.

### app-update::CON-002 GitHub Releases is the only source (direct acceptance)

Applies to: every copy that updates itself. Update information and packages come from the GitHub releases of `aloong-planet/transfer`, never from the R2 download host.

### app-update::CON-003 Only the user restarts the app (direct acceptance)

Applies to: every install. The app restarts into an update only after the user clicked to install it.

## Failure modes and boundaries

### Checking

- Offline, GitHub unreachable or limiting requests: the check fails (app-update::REQ-005/AC-01, app-update::REQ-004/AC-01). There is no quicker retry.
- `settings.json` exists and cannot be read, or is not valid JSON: the switch reads off, since the app cannot know that the user allowed checks.
- The feed answers with a version that is not a release's (mac-distribution::REQ-008, [mac-distribution](mac-distribution.md)), or a release without the package this copy needs: the check counts as failed, and nothing from the answer is shown.
- A release's title, notes and links are outside content and appear nowhere in the app. The only text taken from the feed is the version, shown as text after that validation.
- A formal release marked Latest that is older than the running version is not offered (app-update::US-004/AC-04).

### Downloading

- The connection drops, the disk is full, or the package does not match the SHA-512 in the release's update information: a failed download (app-update::REQ-005/AC-02).
- On macOS the system checks the package's signature against the running app before the update counts as downloaded. One it refuses, and an app running from its DMG or another place it cannot be replaced in, are failed downloads.
- On Windows the packages are not signed: the SHA-512 is the only check, and it comes from the same release as the package.
- The user quits during the download: nothing is installed, and the next check downloads again.

### Installing

- The app is killed or crashes while an update is downloaded: on Windows nothing is installed, and the next check makes it ready again. On macOS the system, which holds the checked update by then, installs it once the app is gone and does not start the app; the next launch runs the new version.
- The computer loses power while an update is downloaded: nothing is installed, and the next check makes it ready again.
- The user quits while a file has not finished and an update is downloaded: the files end as on any quit (transfer-chat::REQ-012/AC-07) and the update installs.
- The files finish while the confirmation is open: it stays open until it is answered.
- A newer release is published while an update is downloaded: the downloaded one is installed first (app-update::REQ-007/AC-01), and a later check offers the newer one.
- A Windows installation made for all users: Windows asks for administrator approval at the install. Declined, nothing is installed, and the app, already closed, is not started again.
- The portable file cannot be replaced because its folder does not allow writing or has no room: after a click, a failed install (app-update::REQ-005/AC-03); on quitting, the file stays as it is.
- Another process holds the portable file after the app has closed: replacing it is tried for 60 seconds. After that the old file stays as it is and nothing is left beside it; when the user had clicked to install, the old version starts again.
- The user moves or deletes the portable file after the app has closed and before it is replaced: no new one is put in its place.
- The user opens the portable file again while it is being replaced after a click: it is not started a second time.
- A copy made by the installer that was opened from another portable app is updated as the installed edition, and that app's file is not touched.
- The portable file's name holds a version, as downloaded, and the update has a later one: the name stays.
- The installation was started with `--user-data-dir`: the restart after a click carries no argument, so the app opens with its default data directory.
- A newer version installed by hand counts as the version going up (app-update::REQ-004/AC-04). A first run, an older version installed over a newer one, and a missing or unreadable record do not.

### Versions without an updater

- 1.2.3 and earlier have none: their users download the first updating version by hand.

## Implementation Decisions

- **The updater** is electron-updater reading the GitHub releases, set to install on quit and never to go back to an older version (ADR-0030).
- **The lifecycle**:

  | State | Trigger | Next state | The user sees |
  |---|---|---|---|
  | idle | a check starts | checking | 正在检查… / Checking… for a check by hand; nothing for an automatic one |
  | checking | a newer version is found | downloading | the update button with its ring |
  | checking | none found, or the check fails | idle | the outcome of a check by hand |
  | downloading | the package is there, checked, and can be installed | downloaded | the button's download icon |
  | downloading | the download fails | idle | the button goes |
  | downloaded | the user clicks to install, and confirms when asked | installing | the turning circle, then the app restarts |
  | downloaded | the user quits | the app closes, and the update is installed | nothing |
  | installing | the install fails while the app runs | idle | app-update::REQ-005/AC-03 |

- **Persisted data**, both in the app's data directory:

  | File | Field | Type | Meaning, and reading another version's data |
  |---|---|---|---|
  | `settings.json` | `autoUpdateCheck` | boolean | The switch. Missing, or not a boolean, counts as true; a file that cannot be read is under Checking above |
  | `last-run-version.json` | `version` | string | The version that last ran, written at every launch of a copy that updates itself. Missing, or not a semantic version, counts as no record |

- **The update information** is the release's `latest-mac.yml` and `latest.yml`, whose content mac-distribution::REQ-007 ([mac-distribution](mac-distribution.md)) defines. The installed edition takes the first `.exe` in `latest.yml`; the portable edition takes the one whose name ends in `-win-portable-update.exe`. A portable copy is told by the variable `PORTABLE_EXECUTABLE_FILE`, which its launcher sets to the path of the file the user started. A program started from a portable app inherits that variable, so a copy with the installer's `Uninstall Transfer.exe` beside its executable is the installed edition whatever the variable says.
- **The restart after an update on Windows** is made by the installer, which passes `--updated`; a packaged build accepts it (mac-distribution::CON-006/AC-01, [mac-distribution](mac-distribution.md)).
- **The portable file is replaced from outside the app.** The launcher keeps its own file open until the app has closed, so the file can be neither overwritten nor renamed before then (measured on Windows Server 2025, 2026-12-21). A separate process, which waits for the app to end, moves the new file over the old one in one step, so that the path holds a whole program at every moment. After a click the app itself first puts the new file beside the old one, under the old one's name followed by `.transfer-update`, and quits only once that has worked; when the user quits without a click, the separate process does that too.

## Out of Scope

- Showing release notes in the app.
- Choosing a channel, skipping a version, or postponing an update.
- Updating from the R2 download host: it holds formal releases only, and the prerelease channels need GitHub's list of releases.
- Offering to move the app to Applications when it runs from its DMG; the website and the README say where to put it.
- Signing the Windows packages.
- How a package is transferred, whole or by its changed parts.
- The iPhone app, which the App Store updates.
