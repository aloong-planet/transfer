# ADR-0027: iPhone transfers go on as a continued background task, and notifications use Apple's local push

- Status: Accepted (2026-12-17)

## Context

iOS suspends an app soon after it leaves the screen and takes its sockets, so a long transfer broke when the user switched apps, and nothing tells the user that a computer is sending while the app is closed. Transfer has no server ([ADR-0001](0001-lan-direct-no-server.md)), so nothing can wake the phone through Apple's push service.

## Options

1. **One continued background task for all the transfers under way, and Apple's Local Push Connectivity for notifications while the app is closed** — chosen.
2. Keep the app awake all the time with silent audio or location updates — rejected: it drains the battery, and App Review guideline 2.5.4 allows background services for their intended purposes only.
3. Background `URLSession` for transfers — rejected: it uploads and downloads but cannot receive what a computer sends, and the protocol has the computer connect to the phone.
4. Apple's push service with a relay server — rejected: it needs the internet and a server, against ADR-0001. Local push needs neither.

## Decision

We choose **option 1**. A transfer of files that begins while the app is in front starts one continued background task, which covers every transfer until none is left and reports progress also while the other side is deciding. Notifications come from the app itself while it is running in the background; while it is closed, they are to come from a local push extension once Apple grants the entitlement.

## Consequences

- Positive: a transfer survives switching to another app, and iOS shows its progress and lets the user stop it.
- Positive: the desktop and the protocol stay as they are for transfers.
- Negative: the task can begin only in front, so the phone still cannot be reached when the app is in the background with nothing under way.
- Negative: it needs iOS 26. On earlier versions a transfer has about half a minute in the background, and then waits for the app to be in front again (ADR-0028).
- Negative: iOS may end the task when the phone is hot or busy; the transfer then waits for the app to be in front again.
- Negative: Apple asks for the task to follow from a user's action, and a file accepted automatically has none on the phone. App Review could object.
- Negative: notifications while the app is closed depend on an entitlement Apple may refuse.
- Negative: not yet verified: whether a local push extension may listen for the computers' connections. If not, the extension has to keep a connection open to each computer, which changes the desktop.
- Neutral: local push works only on Wi-Fi networks the user has named, at most 10.

## Sources

- Spec: [ios-client](../specs/ios-client.md).
- Measured on an iPhone 15 Pro with iOS 27.2.1: with the app in the background, a 3-minute transfer to the phone completed; without the task one broke after 27 seconds.
- Apple, [Performing long-running tasks on iOS and iPadOS](https://developer.apple.com/documentation/backgroundtasks/performing-long-running-tasks-on-ios-and-ipados) and [Local push connectivity](https://developer.apple.com/documentation/networkextension/local-push-connectivity).
- Apple engineer on tasks that report no progress for about 30 seconds and on starting tasks in the background: [forum thread 808756](https://developer.apple.com/forums/thread/808756).
