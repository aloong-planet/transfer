import Foundation
import UniformTypeIdentifiers

/// A file in the receive folder.
struct ReceivedFile: Identifiable, Equatable, Sendable {
    let url: URL
    let size: Int64
    let date: Date
    /// Who sent it; nil once that device is removed, as its conversation goes with it
    let peer: String?

    var id: URL { url }
    var name: String { url.lastPathComponent }

    /// Every file in the folder and the folders the user made in it, newest first.
    static func list(in folder: URL, messages: [Message]) -> [ReceivedFile] {
        var records: [String: (message: Message, size: Int64)] = [:]
        for message in messages where message.direction == .received && message.status == .done {
            // A name can be used again after its file is deleted: the last one counts
            if case .file(_, let size, let path?) = message.content { records[path] = (message, size) }
        }
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .fileSizeKey, .addedToDirectoryDateKey, .creationDateKey]
        let folder = folder.resolvingSymlinksInPath()
        let files = FileManager.default.enumerator(
            at: folder, includingPropertiesForKeys: Array(keys), options: [.skipsHiddenFiles, .skipsPackageDescendants]
        )
        var result: [ReceivedFile] = []
        while let url = files?.nextObject() as? URL {
            guard let values = try? url.resourceValues(forKeys: keys), values.isRegularFile == true else { continue }
            let isAtTop = url.deletingLastPathComponent().resolvingSymlinksInPath().path == folder.path
            let record = isAtTop ? records[url.lastPathComponent] : nil
            // An empty file that was not sent empty holds the name of one still being received
            if values.fileSize ?? 0 == 0, record?.size != 0 { continue }
            result.append(ReceivedFile(
                url: url, size: Int64(values.fileSize ?? 0),
                date: record?.message.date ?? values.addedToDirectoryDate ?? values.creationDate ?? .distantPast, peer: record?.message.peer
            ))
        }
        return result.sorted { $0.date == $1.date ? $0.name < $1.name : $0.date > $1.date }
    }
}

/// The kinds the Files tab tells apart.
enum FileCategory: CaseIterable {
    case all, media, documents, other

    init(_ name: String) {
        let type = UTType(filenameExtension: (name as NSString).pathExtension)
        func isAny(_ types: [UTType]) -> Bool { types.contains { type?.conforms(to: $0) == true } }
        self = switch FileKind(name).icon {
        case .fileImage, .fileVideo: .media
        case .fileText, .fileSheet, .fileArchive: .documents
        case .fileAudio: .other
        default:
            if isAny([.image, .movie]) { .media } else if isAny([.text, .presentation, .spreadsheet, .archive, .epub]) { .documents } else { .other }
        }
    }

    func includes(_ file: ReceivedFile) -> Bool { self == .all || self == FileCategory(file.name) }
}
