# ADR-0030: Installed copies update themselves from GitHub Releases, offered rather than pushed

- Status: Accepted (2026-12-21)

## Context

An installed copy cannot learn of a newer release, and Transfer has no server and otherwise never connects beyond the local network (ADR-0001). It ships as three macOS builds signed with Developer ID, an unsigned Windows installer, an unsigned Windows portable file and a Mac App Store build.

## Options

1. **electron-updater reading GitHub Releases, checking at launch and daily behind a switch that is on by default, downloading what it finds at once, and installing on a click or on quit**
2. Reading the R2 download host — rejected: it holds formal releases only, so the prerelease channels would have to be rebuilt by hand.
3. Installing as soon as the download completes, or restarting without a click — rejected: it interrupts transfers at a moment the user did not choose.
4. Automatic checks off by default, or without a switch — rejected: off, most users would never turn them on; without a switch, a user who wants no internet connection could not stop them.
5. Windows only announcing a new version, because its packages are unsigned — rejected by the owner: the same file is what a user downloads by hand, with less checking.
6. Signing the Windows packages first — deferred: it needs a certificate the project does not have. Restart condition: one is obtained, and the updater then also checks the publisher.
7. Keeping electron-updater's random identifier per installation — rejected: it lets GitHub tell installations apart, and only the staged rollout, computed on the machine, uses it.
8. Updating Windows from the files people download — rejected: every update would count as a download on the website.
9. The portable edition only announcing a new version — rejected: its file can be replaced once its launcher has closed.

## Decision

We choose **option 1**, as [app-update](../specs/app-update.md) states it, for the macOS Developer ID builds and both Windows editions. The Mac App Store build leaves updates to the App Store, and a run from source never checks. The channel follows the installed version, every installation sends the same fixed identifier, and Windows updates come from separately named copies of the installers.

## Consequences

- Positive: Installed copies stay current without the user watching the website, and nothing restarts the app without a click.
- Positive: On macOS an update is installed only when its signature matches the running app, so a replaced package does not run.
- Negative: On Windows whoever can change a GitHub release can run code on every installed copy: the SHA-512 checked comes from that same release. Nothing on the machine would report it.
- Negative: Transfer now contacts GitHub without being asked, which shows GitHub the user's IP address. Turning the switch off stops it.
- Negative: Where GitHub is slow or blocked, automatic checks fail without a word, and those users see no update until a check gets through.
- Negative: Every installed copy fixes the feed, the file names and the form of the update information, so moving away needs releases that serve both for as long as old copies remain.
- Negative: A universal macOS installation becomes a single-architecture one with its first update.
- Negative: The portable edition's file is replaced by a hidden PowerShell process that outlives the app. Not yet verified: that antivirus products on users' machines let it do so; when one stops it, the old version stays.
- Neutral: Versions up to 1.2.3 have no updater, so their users move once by hand.

## Sources

- electron-updater 6.8.9's published package: `out/MacUpdater.js`, `out/NsisUpdater.js`, `out/AppUpdater.js`, `out/providers/GitHubProvider.js`; app-builder-lib 26.17.0's NSIS templates.
- aloong-planet/agentshed ADR-0032, whose design this follows.
- Measured on Windows Server 2025 (GitHub Actions), 2026-12-21 and 22: replacing the portable file while its launcher runs fails with EBUSY; replacing it from a hidden PowerShell once the launcher has closed works on NTFS and exFAT, with and without a restart, and a file held by another process stays the old one.
