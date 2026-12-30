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

    // What other devices can make the phone read, keep and do is limited as on the desktop (discovery::REQ-005,
    // discovery::REQ-006): any device on the network can send whatever it likes.

    /// The body of a request, and an answer to one, other than a list of files
    static let maxSmallBody = 64 * 1024
    /// A list of files, and the answer to it
    static let maxFileList = 8 * 1024 * 1024
    /// The bodies over `maxSmallBody` that are arriving at the same time
    static let maxBodiesTogether = 32 * 1024 * 1024
    static let bodyTime: TimeInterval = 30
    static let maxConnections = 2048
    /// The devices in the list (ios-client::REQ-001/AC-09)
    static let maxDevices = 500
    /// The announcements being answered at the same time
    static let maxReplies = 128
    /// The files of a request, and those of all requests that wait
    static let maxFiles = 30_000

    static func isPeerFingerprint(_ value: String) -> Bool {
        !value.isEmpty && value.utf16.count <= maxFingerprintLength
    }

    static func isPort(_ value: Int) -> Bool { (1...65_535).contains(value) }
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
    /// The longest text kept, in UTF-16 code units
    private static let maxText = 128
    private static let types: Set<String> = ["mobile", "desktop", "web", "headless", "server"]

    /// What another device tells of itself. A field of another type reads as absent, as does a port or a device type
    /// that is none, and a long text is cut (discovery::REQ-006/AC-01). Only true states `textsAlongsideFiles`
    /// (transfer-chat::REQ-016/AC-05).
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        func told<T: Decodable>(_ key: CodingKeys) -> T? { try? fields.decodeIfPresent(T.self, forKey: key) }
        alias = Self.cut(try fields.decode(String.self, forKey: .alias))
        version = told(.version).map(Self.cut)
        deviceModel = told(.deviceModel).map(Self.cut)
        deviceType = told(.deviceType).flatMap { Self.types.contains($0) ? $0 : nil }
        fingerprint = try fields.decode(String.self, forKey: .fingerprint)
        port = told(.port).flatMap { LocalSend.isPort($0) ? $0 : nil }
        `protocol` = told(.protocol).flatMap { ["http", "https"].contains($0) ? $0 : nil }
        download = told(.download)
        announce = told(.announce)
        textsAlongsideFiles = told(.textsAlongsideFiles)
    }

    private static func cut(_ text: String) -> String {
        guard let end = text.utf16.index(text.startIndex, offsetBy: maxText, limitedBy: text.endIndex) else { return text }
        // A pair of code units the cut would split goes as a whole
        return String(text[..<(end.samePosition(in: text.unicodeScalars) ?? text.utf16.index(before: end))])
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

    var sameFile: SameFile? { SameFile(resumeKey: resumeKey, size: size, sha256: sha256) }
}

extension FileMeta {
    /// What a request tells of a file. One without a name or a size, or with a text longer than a sender has a use for,
    /// refuses the request (discovery::REQ-006/AC-06); a field nothing depends on reads as absent
    /// (discovery::REQ-006/AC-08).
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        func told(_ key: CodingKeys) -> String? { try? fields.decodeIfPresent(String.self, forKey: key) }
        func isLong(_ text: String?, _ most: Int) -> Bool { (text?.utf16.count ?? 0) > most }
        fileName = try fields.decode(String.self, forKey: .fileName)
        size = try fields.decode(Int64.self, forKey: .size)
        (sha256, resumeKey, preview) = (told(.sha256), told(.resumeKey), told(.preview))
        let type = told(.fileType)
        fileType = isLong(type, 128) ? "" : type ?? ""
        id = "" // the request names the file
        // The largest whole number every sender can state exactly, 2^53 - 1
        guard (0...9_007_199_254_740_991).contains(size), !isLong(fileName, 4096), !isLong(sha256, 128), !isLong(resumeKey, 128) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Not a file"))
        }
    }
}

/// What a file and a resend of it have in common: the resend continues from the bytes held for that one
/// (transfer-chat::REQ-014/AC-04). Nil without a `resumeKey` and a SHA-256 to compare.
struct SameFile: Hashable, Sendable {
    let resumeKey: String
    let size: Int64
    let sha256: String

    init?(resumeKey: String?, size: Int64, sha256: String?) {
        guard let resumeKey, let sha256 else { return nil }
        (self.resumeKey, self.size, self.sha256) = (resumeKey, size, sha256)
    }
}

extension Sequence<Int64> {
    /// Their sum, or the largest number there is when it is more
    var total: Int64 {
        reduce(0) { sum, size in
            let (more, isTooLarge) = sum.addingReportingOverflow(size)
            return isTooLarge ? .max : more
        }
    }
}

struct PrepareUploadRequest: Codable, Sendable {
    var info: DeviceInfo
    var files: [String: FileMeta]

    /// The text of a text message: one file of type text with its content in `preview`. Nil for real files, among them a
    /// .txt file from LocalSend, which has that type too and no `preview`.
    var textMessage: String? {
        guard files.count == 1, let file = files.first?.value, ["text", "text/plain"].contains(file.fileType),
              let preview = file.preview else { return nil }
        guard preview.utf8.count > LocalSend.maxReceiveTextBytes else { return preview }
        return String(decoding: preview.utf8.prefix(LocalSend.maxReceiveTextBytes), as: UTF8.self)
    }
}

extension PrepareUploadRequest {
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        info = try fields.decode(DeviceInfo.self, forKey: .info)
        files = try fields.decode([String: FileMeta].self, forKey: .files)
        for id in files.keys {
            guard id.utf16.count <= 1024 else {
                throw DecodingError.dataCorruptedError(forKey: .files, in: fields, debugDescription: "A file's id is too long")
            }
            files[id]?.id = id
        }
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
