// Not tested here: ios-client::REQ-008/AC-06, the long press on a text message that offers 复制 / Copy. It is a SwiftUI
// context menu (ChatView), reached only by a long press, and this project has no UI test target to drive one. Test it
// when a UI test target is added.
import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import Transfer

@MainActor
struct ClipboardPasteTests {
    /// What the Files app puts on the clipboard: the file itself, and a type of its own
    private func copiedInFiles(_ name: String, _ data: Data) throws -> NSItemProvider {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent(name)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url)
        let provider = NSItemProvider()
        provider.suggestedName = url.deletingPathExtension().lastPathComponent
        provider.registerDataRepresentation(forTypeIdentifier: "com.apple.DocumentManager.FPItem.File", visibility: .all) { done in
            done(Data(), nil)
            return nil
        }
        let type = try #require(UTType(filenameExtension: url.pathExtension))
        provider.registerFileRepresentation(for: type, visibility: .all, openInPlace: true) { done in
            done(url, true, nil)
            return nil
        }
        return provider
    }

    private func provider(_ types: [(UTType, Data)], name: String? = nil) -> NSItemProvider {
        let provider = NSItemProvider()
        provider.suggestedName = name
        for (type, data) in types {
            provider.registerDataRepresentation(for: type, visibility: .all) { done in
                done(data, nil)
                return nil
            }
        }
        return provider
    }

    @Test(arguments: ["notes.txt", "paper.pdf", "photo.jpeg", "odd.qqq"])
    func aFileCopiedInTheFilesAppIsPastedWhole(_ name: String) async throws {
        let copied = try copiedInFiles(name, Data("content of \(name)".utf8))
        let text = NSItemProvider(object: "a caption" as NSString)
        let files = Clipboard.files(in: [text, copied])
        #expect(files == [copied])
        let url = try await OutgoingFiles.copy(of: copied)
        #expect(url.lastPathComponent == name)
        #expect(try String(contentsOf: url, encoding: .utf8) == "content of \(name)")
        #expect(url.path.hasPrefix(AppFolders.outgoing.path))
    }

    @Test func aPhotoKeepsItsNameAndANamelessPictureGetsOne() async throws {
        let photo = provider([(.jpeg, Data([1]))], name: "IMG_0002")
        let picture = provider([(.png, Data([2])), (.url, Data("https://example.com/a.png".utf8))])
        #expect(Clipboard.files(in: [photo, picture]) == [photo, picture])
        let named = try await OutgoingFiles.copy(of: photo)
        #expect(named.deletingPathExtension().lastPathComponent == "IMG_0002")
        #expect(FileKind(named.lastPathComponent).isImage)
        let first = try await OutgoingFiles.copy(of: picture), second = try await OutgoingFiles.copy(of: picture)
        #expect(first.lastPathComponent.hasPrefix(String(localized: "file.imagePrefix") + "_"))
        #expect(first.pathExtension == "png")
        #expect(first != second)
    }

    // ios-client::REQ-008/AC-07: a picture goes in a format the desktop shows, under the name of ios-client::REQ-008/AC-02
    @Test(arguments: [(nil, false), ("IMG_0003", false), (nil, true)] as [(String?, Bool)])
    func aPictureInAnotherFormatIsPastedAsAJPEGOrPNG(_ name: String?, _ transparent: Bool) async throws {
        let heic = try Data(contentsOf: TestPicture.make(.heic, transparent: transparent))
        let url = try await OutgoingFiles.copy(of: provider([(.heic, heic)], name: name))
        let content = try TestPicture.Content(url)
        let expected: UTType = transparent ? .png : .jpeg
        #expect(content.type == expected)
        #expect(url.pathExtension == (transparent ? "png" : "jpeg"))
        #expect(content.colour(10, 10) == (transparent ? "clear" : "red"))
        #expect(content.colour(30, 10) == "blue")
        let stem = url.deletingPathExtension().lastPathComponent
        let isNamedRight = if let name { stem == name } else { stem.hasPrefix(String(localized: "file.imagePrefix") + "_") }
        #expect(isNamedRight, "\(stem)")
    }

    // ios-client::REQ-008/AC-07: what is copied in the Files app is a file, whatever is in it
    @Test func aPictureCopiedInTheFilesAppIsPastedAsItIs() async throws {
        let heic = try Data(contentsOf: TestPicture.make(.heic))
        let url = try await OutgoingFiles.copy(of: copiedInFiles("photo.heic", heic))
        #expect(url.lastPathComponent == "photo.heic")
        #expect(try Data(contentsOf: url) == heic)
    }

    @Test func textIsNotAFile() {
        let rich = provider([(.flatRTFD, Data()), (.rtf, Data()), (.utf8PlainText, Data("x".utf8)), (.png, Data())])
        let link = NSItemProvider(object: URL(string: "https://example.com/a.pdf")! as NSURL)
        #expect(Clipboard.files(in: [NSItemProvider(object: "hello" as NSString), rich, link]).isEmpty)
    }

    @Test func aFolderIsAFileThatCannotBeRead() async throws {
        let folder = FileManager.default.temporaryDirectory
        let copied = NSItemProvider()
        copied.registerFileRepresentation(for: .folder, visibility: .all, openInPlace: true) { done in
            done(folder, true, nil)
            return nil
        }
        #expect(Clipboard.files(in: [copied]).count == 1)
        await #expect(throws: (any Error).self) { try await OutgoingFiles.copy(of: copied) }
    }
}

struct ClipboardCopyTests {
    @Test(arguments: [UTType.jpeg, .png])
    func whatEveryAppReadsIsCopiedAsItIs(_ type: UTType) throws {
        let url = try TestPicture.make(type)
        let item = try #require(Clipboard.pasteboardItem(forImageAt: url))
        #expect(Array(item.keys) == [type.identifier])
        #expect(item[type.identifier] == (try Data(contentsOf: url)))
    }

    @Test func otherFormatsAreCopiedAsAnUprightPicture() throws {
        let item = try #require(Clipboard.pasteboardItem(forImageAt: TestPicture.make(.heic, orientation: 6)))
        let data = try #require(item[UTType.jpeg.identifier])
        let image = try #require(UIImage(data: data))
        #expect(image.imageOrientation == .up)
        #expect(image.size == CGSize(width: 20, height: 40))
    }

    @Test func whatIsNoPictureIsNotCopied() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        try Data("not a picture".utf8).write(to: url)
        #expect(Clipboard.pasteboardItem(forImageAt: url) == nil)
    }
}
