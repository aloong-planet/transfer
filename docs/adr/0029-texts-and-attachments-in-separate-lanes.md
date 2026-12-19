# ADR-0029: Texts and attachments go to a device in two lanes, and the receiver takes a text while it takes files

- Status: Accepted (2026-12-19)

## Context

Both apps send everything to a device through one queue, so a text, or a photo, waits behind a video already going. The receiver also refuses any request as busy while it holds its single session, a text included. LocalSend receivers, third-party apps and earlier Transfer versions refuse a text while they take files.

## Options

1. **Two lanes, as Signal does: texts in one, attachments (images, videos, audio and other files) in the other; the receiver takes a text at any time** — chosen.
2. A lane for each kind (text, image, video, audio, file), the receiver taking one send of each kind at a time — rejected: none of the chat apps examined splits attachments by kind, and it needs a shared kind table, a mixed selection split into several sends and a receiver lock per kind.
3. Three lanes: text, images, and everything else — rejected: a large file would still hold a video back, so it keeps half of what option 2 costs without its whole result.
4. Texts held toward every receiver while this device's attachment send awaits the answer, with no marker — rejected: a text toward a current Transfer would wait for the receiver's user, up to the time a request may wait.
5. One queue for everything, as today — rejected: the owner wants a text not to wait behind a video.

## Decision

We choose **option 1**.

- Each device a send goes to has a text lane and an attachment lane. The lanes do not wait for each other; within a lane sends go one at a time in the order made. A file waiting for its connection (ADR-0028) does not hold the attachment lane.
- A text over the text-message limit goes as a `.txt` file, so it is an attachment.
- The receiver takes a text whatever its single session is doing: transferring, asking the user, or a file waiting to resume (ADR-0028). File transfers stay one at a time.
- A text refused as busy is sent again once this device's attachment send to that receiver is over; with none in progress, busy fails the text as before.
- Transfer's device info states that it takes texts alongside files. Toward a receiver that does not state it, a text waits while this device's attachment send to it awaits the receiver's answer, since such a receiver replaces a pending request with a text from the same device.

## Consequences

- Positive: a text arrives while a video is being sent or received, between Transfer apps in both directions.
- Positive: toward a receiver that refuses texts while taking files, a text is no worse off than before: it arrives after the file this device was sending.
- Negative: a text sent after an attachment may arrive and be shown before it, so the two ends can list them in different orders.
- Negative: a photo still waits behind a video going to the same device.
- Negative: toward an older Transfer, a text still waits while the receiver's user has not answered this device's file request.
- Negative: a text toward a third-party receiver busy with another device's files still fails as busy, as before.
- Negative: the receiver now answers a text outside the single-session rule that LocalSend's own receiver keeps, so Transfer differs from it there; both apps must change together (ADR-0026).
- Neutral: a text is delivered whole in its request and needs no upload, so taking it outside the single session leaves file transfers, their timeouts and resuming as they are.

## Sources

- Spec: [transfer-chat](../specs/transfer-chat.md) and [ios-client](../specs/ios-client.md).
- Signal-Android `c05596c`, `RecipientId.kt`: `toQueueKey(forMedia)` gives `"RecipientId::$id::MEDIA"` for sends with media, a serial queue apart from the recipient's other sends.
- Signal-iOS `8bbac78`, `MessageSenderJobQueue.swift`: "Non-media messages get an extra slot to run so that they don't get stuck behind media messages".
- LocalSend `c9c3e3f`, `packages/core/src/http/server/v2.rs`: "Claim the single session slot.", answering 409 "Blocked by another session".
