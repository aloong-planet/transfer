import Foundation

// LocalSend v2 as the desktop speaks it: the wire names and limits here mirror src/shared/types.ts and
// src/shared/protocol.ts. A change on either side has to keep both working together (ios/interop).

enum LocalSend {
    static let multicastAddress = "224.0.0.167"
    static let defaultPort = 53317
    /// Value of the `version` field in every message
    static let version = "2.0"
    static let register = "/api/localsend/v2/register"
    static let info = "/api/localsend/v2/info"
    static let prepareUpload = "/api/localsend/v2/prepare-upload"
    static let upload = "/api/localsend/v2/upload"
    static let cancel = "/api/localsend/v2/cancel"

    /// How long the sender waits for the answer to prepare-upload: longer than the receiver's `acceptWindow`
    static let prepareTimeout: TimeInterval = 6 * 60
    /// How long the user may take to accept or decline
    static let acceptWindow: TimeInterval = 5 * 60
    static let connectTimeout: TimeInterval = 10
    /// Sender's idle timeout for one upload; longer than the receiver's `sessionIdle` plus its sweep (ADR-0020)
    static let uploadIdle: TimeInterval = 45
    /// Receiver's idle timeout for a session: the time since bytes last arrived, never a total duration
    static let sessionIdle: TimeInterval = 30
    /// How long a file waits for its connection from when it stopped (transfer-chat::REQ-012/AC-05)
    static let waitLimit: TimeInterval = 24 * 60 * 60
    /// Whether the 24 hours from `since` are over at `now`: for a waiting file, a cancel and a receipt alike
    /// (transfer-chat::REQ-012/AC-05, AC-06, AC-08, REQ-013/AC-01)
    static func waitIsOver(since: Date, at now: Date) -> Bool { now.timeIntervalSince(since) >= waitLimit }
    /// How often a waiting sent file looks again for its receiver, as the desktop does
    static let resumeRetry: TimeInterval = 5
    static let registerTimeout: TimeInterval = 3
    /// Interval between announcements. The desktop shows a device as offline after 15 s of silence.
    static let heartbeat: TimeInterval = 5

    static let maxFingerprintLength = 128
    /// A longer text is sent as a .txt file
    static let maxSendTextBytes = 32 * 1024
    static let maxReceiveTextBytes = 64 * 1024

    static func isPeerFingerprint(_ value: String) -> Bool {
        !value.isEmpty && value.utf16.count <= maxFingerprintLength
    }
}

/// A device's description of itself. `port` and `protocol` are absent from a register response.
struct DeviceInfo: Codable, Equatable, Sendable {
    var alias: String
    var version: String?
    var deviceModel: String?
    var deviceType: String?
    var fingerprint: String
    var port: Int?
    var `protocol`: String?
    var download: Bool?
    /// Only in a UDP announcement: true asks the others to answer
    var announce: Bool?
    /// The device takes a text while it asks about or receives files (transfer-chat::REQ-016/AC-05). Only true states it.
    var textsAlongsideFiles: Bool?
}

extension DeviceInfo {
    /// A `textsAlongsideFiles` that is not a boolean reads as absent rather than failing the whole device info: any
    /// value other than true does not state it (transfer-chat::REQ-016/AC-05).
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        alias = try fields.decode(String.self, forKey: .alias)
        version = try fields.decodeIfPresent(String.self, forKey: .version)
        deviceModel = try fields.decodeIfPresent(String.self, forKey: .deviceModel)
        deviceType = try fields.decodeIfPresent(String.self, forKey: .deviceType)
        fingerprint = try fields.decode(String.self, forKey: .fingerprint)
        port = try fields.decodeIfPresent(Int.self, forKey: .port)
        `protocol` = try fields.decodeIfPresent(String.self, forKey: .protocol)
        download = try fields.decodeIfPresent(Bool.self, forKey: .download)
        announce = try fields.decodeIfPresent(Bool.self, forKey: .announce)
        textsAlongsideFiles = try? fields.decodeIfPresent(Bool.self, forKey: .textsAlongsideFiles)
    }
}

struct FileMeta: Codable, Sendable {
    var id: String
    var fileName: String
    var size: Int64
    var fileType: String
    var sha256: String?
    /// The text itself when the "file" is a text message
    var preview: String?
    /// The resume extension (ADR-0028): made for a file when it is first sent, carried by a resend of it
    var resumeKey: String?

    /// Whether this file is a resend of the one an earlier request named so, with its size and SHA-256 unchanged: it
    /// then continues from the bytes held for that one (transfer-chat::REQ-014/AC-04). Never without a `resumeKey` and
    /// a SHA-256 to compare.
    func resends(resumeKey earlierKey: String?, size earlierSize: Int64, sha256 earlierSum: String?) -> Bool {
        guard let earlierKey, let earlierSum else { return false }
        return resumeKey == earlierKey && size == earlierSize && sha256 == earlierSum
    }
}

struct PrepareUploadRequest: Codable, Sendable {
    var info: DeviceInfo
    var files: [String: FileMeta]

    /// The text of a text message: one file of type text with its content in `preview`. Nil for real files.
    var textMessage: String? {
        guard isTextMessage, let preview = files.first?.value.preview else { return nil }
        guard preview.utf8.count > LocalSend.maxReceiveTextBytes else { return preview }
        return String(decoding: preview.utf8.prefix(LocalSend.maxReceiveTextBytes), as: UTF8.self)
    }

    var isTextMessage: Bool {
        guard files.count == 1, let type = files.first?.value.fileType else { return false }
        return type == "text" || type == "text/plain"
    }
}

struct PrepareUploadResponse: Codable, Sendable {
    var sessionId: String
    /// File id -> upload token, for the accepted files only
    var files: [String: String]
    /// Only from a receiver that resumes, to a sender that does (ADR-0028): file id -> bytes held
    var resume: [String: Int64]?
}

enum Fingerprint {
    /// Two spellings of one fingerprint are equal: Transfer writes colon-separated upper-case hex, LocalSend plain hex.
    static func matches(_ a: String, _ b: String) -> Bool {
        normalized(a) == normalized(b)
    }

    static func normalized(_ value: String) -> String {
        value.replacingOccurrences(of: ":", with: "").lowercased()
    }
}
