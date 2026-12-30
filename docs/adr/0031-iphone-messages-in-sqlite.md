# ADR-0031: The iPhone app keeps its messages in SQLite, through the library iOS ships

- Status: Accepted (2026-12-30)

## Context

Any device on the network can send the phone texts, each up to megabytes long and as many as it likes, and iOS ends an app that takes too much memory. The app keeps every message until its device is removed, and has to find and change single ones while transfers go on.

## Options

1. **One SQLite database, through the SQLite library that iOS ships and a small wrapper of the app's own** — chosen.
2. One JSON file with all messages — rejected: it is read whole at the start and written whole at every change, so both grow with everything that was ever received.
3. JSON split up, into a file per conversation or an appended log — rejected: one conversation can hold everything a device sent, and finding, changing and deleting single messages would need an index and a clean-up of the app's own.
4. SwiftData or Core Data — rejected: they keep the same SQLite behind an object graph with its own change tracking, while the app's messages are values that are saved, changed by their id and read by their place.
5. GRDB — rejected: it would be the first third-party package in the app, for two tables.
6. A database that the app encrypts itself — rejected: iOS keeps other apps out of the app's folder and encrypts it until the phone is first unlocked after a restart. The app's own key would lie on the same phone, and SQLite as iOS ships it cannot encrypt.

## Decision

We choose **option 1**. The messages, and the receipts that let a sender confirm a file, are in one database. Of the messages in the database, the app holds in memory only the unfinished ones, the last of each conversation, and those it read last for the screen. What arrives is recorded on disk before its sender is told that it did, save a file that arrives while there is no room for its record (ios-client::REQ-006/AC-06); the other changes are written together within half a second. The cancels and the devices, whose number is limited, stay JSON files.

## Consequences

- Positive: starting the app and saving a change do not read or write all the messages, and a flood of texts fills the phone's storage and not the app's memory.
- Positive: a full disk loses nothing that was on it: what finds no room is refused to its sender, or written once there is room if the app is still open then (ios-client::REQ-006/AC-05).
- Negative: nothing limits how large the database grows; only removing a device makes it smaller.
- Negative: the SQL and the mapping of its columns are written by hand, and only tests find a mistake in them.
- Negative: the app reads and writes its messages on the main thread, apart from the Files tab's reads, so a slow one there stops the screen. Not yet verified: how long they take on an iPhone.
- Negative: a build from before this decision does not read the database, so going back to one shows empty conversations.
- Negative: when the phone loses power, the last changes can be lost without a report; the app being ended loses none that were written.
- Negative: whoever holds the unlocked phone can read the messages in the app, and they are part of the phone's backups.
- Neutral: the desktop uses SQLite too (ADR-0003), with tables of its own.

## Sources

- Spec: [ios-client](../specs/ios-client.md), ios-client::REQ-006 and Implementation Decisions.
- Measured on the iPhone simulator, on a loaded Mac: 2,000 texts of 64 KB as JSON took 213 MB and 0.59 s for each save; 3,000 texts of 60 KB in the database take 74 MB after a start of 7 ms, and 100,000 short messages 70 MB.
- SQLite, [Write-Ahead Logging](https://www.sqlite.org/wal.html), section 2.3: with `synchronous` set to NORMAL "transactions are no longer durable and might rollback following a power failure or hard reset", and commits are fast except the one that runs a checkpoint.
- Apple Platform Security: [Security of runtime process](https://support.apple.com/guide/security/security-of-runtime-process-sec15bfe098e/web), third-party apps cannot reach files of others; [Data Protection classes](https://support.apple.com/guide/security/data-protection-classes-secb010e978a/web), the default class for their data is "Protected Until First User Authentication".
