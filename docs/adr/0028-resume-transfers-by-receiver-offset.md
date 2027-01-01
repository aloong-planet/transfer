# ADR-0028: An interrupted transfer resumes from what the receiver holds, through Transfer's own extension of the protocol

- Status: Accepted (2026-12-19)

## Context

A file transfer that breaks, because the Wi-Fi drops, the phone is suspended or an app is closed, has to start again from the first byte, and LocalSend v2, which Transfer speaks with every peer, defines no way to continue one. Third-party LocalSend apps and earlier Transfer versions must still be able to send to Transfer and receive from it.

## Options

1. **Transfer's own extension of LocalSend v2, modelled on the IETF resumable-upload draft: the sender asks the receiver how many bytes of a file it holds, sends the rest from there, and the whole file's sha256 is checked at the end** — chosen.
2. Implement the IETF draft itself (upload resources created by the server, `PATCH` with `application/partial-upload`, 104 interim responses) — rejected: it is still a changing draft, and its upload resources do not map onto LocalSend's session and per-file token, so it would be a second upload path beside the one every peer speaks.
3. Apple's resumable uploads in `URLSession` on the iPhone — rejected: they cover only the phone's uploads and need the server to speak a draft revision Apple does not name, so the desktop's sending and the phone's receiving would still need option 1.
4. tus 1.0 — rejected: the same shape as a separate protocol with its own creation step, beside a LocalSend session that already names each file.
5. A checksum for each resumed piece, as tus's checksum extension does — rejected: LocalSend already carries the whole file's sha256, which catches any damage on the way; a check per piece would only save more of a damaged file.
6. Keep sending from the first byte after a break, as LocalSend does — rejected: the owner wants a break to cost only what was not yet received.

## Decision

We choose **option 1**.

- Each file of a send carries a resume key that a resend of that file keeps and a new send of the same file does not. The receiver keeps the bytes it holds under that key and the sender's fingerprint, and continues a file only when its size and sha256 match what it held.
- The receiver, never the sender's memory, says where a file continues. Bytes that arrive for another position are refused with the position the receiver holds.
- At the end the receiver checks the sha256 over every byte of the file as written, those kept from before included.
- A transfer whose connection drops waits for it and continues by itself instead of failing, and while it waits the receiver does not hold its single-session lock, so other devices can send meanwhile.
- A peer that does not answer the extension gets a plain LocalSend transfer, which starts from the first byte.

## Consequences

- Positive: a short drop, a suspended phone or an app closed and reopened costs only the bytes not yet received, between desktops and between a desktop and the iPhone, in both directions.
- Positive: third-party LocalSend apps and earlier Transfer versions keep working, restarting from zero as before.
- Negative: the receiver keeps partial files for up to 24 hours after a transfer stops, in the receive folder on the desktop, and with no disk-space pre-check (ADR-0020) several of them can fill a disk before any is completed.
- Negative: a resend that continues from bytes kept across an app restart reads them again to hash them, and pauses for a time that grows with what was kept.
- Negative: that sha256 does not show damage the kept bytes take on the disk: the file arrives damaged, unnoticed. Only after an app restart are they read back and hashed anew, and the file fails.
- Negative: the extension exists twice, in TypeScript and in Swift (ADR-0026), and both must change together.
- Negative: a peer that never returns leaves a transfer waiting for up to 24 hours, unless the user cancels it.
- Neutral: dropping the same file again is a new send and starts from zero, since it carries a new resume key.

## Sources

- Spec: [transfer-chat](../specs/transfer-chat.md) and [ios-client](../specs/ios-client.md).
- LocalSend Protocol v2.2, README at commit `62bd340` (https://github.com/localsend/protocol/blob/62bd3406ec80d62f2ed46269cdc06c4dcc391083/README.md): it defines no resume mechanism; the receiver checks the whole file's sha256 and answers 422 on a mismatch.
- IETF, [draft-ietf-httpbis-resumable-upload-16](https://www.ietf.org/archive/id/draft-ietf-httpbis-resumable-upload-16.txt) (23 November 2026): the client fetches the offset with `HEAD`, continues with `Upload-Offset`, and the draft defines no checksum since revision -11; interop version 11.
- [tus 1.0](https://tus.io/protocols/resumable-upload): `HEAD` for the offset, `PATCH` with `Upload-Offset`, 409 when the offsets differ.
- Apple, [uploadTask(withResumeData:)](https://developer.apple.com/documentation/foundation/urlsession/uploadtask(withresumedata:)): "Requires the server to support the latest resumable uploads Internet-Draft"; [Pausing and resuming uploads](https://developer.apple.com/documentation/foundation/pausing-and-resuming-uploads) links revision -01.
