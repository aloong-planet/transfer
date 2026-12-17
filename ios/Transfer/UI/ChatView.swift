import PhotosUI
import QuickLook
import SwiftUI

struct ChatView: View {
    let peer: String
    @Environment(AppModel.self) private var model
    @State private var draft = ""
    @State private var picking = false
    @State private var importing = false
    @State private var photos: [PhotosPickerItem] = []
    /// Files being copied out of the photo library or the Files app
    @State private var preparing = 0
    @State private var importFailed = false
    @State private var preview: URL?

    var body: some View {
        let messages = model.conversation(peer)
        let device = model.device(peer)
        ScrollView {
            LazyVStack(spacing: 10) {
                ForEach(messages) { message in
                    MessageRow(message: message, progress: model.progress[message.id], preview: $preview)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .background(.appBackground)
        .overlay {
            if messages.isEmpty {
                VStack(spacing: 12) {
                    IconView(.messageCircle, size: 40)
                    Text("chat.empty").font(.subheadline)
                }
                .foregroundStyle(.muted)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { inputBar }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(device?.name ?? "").font(.headline).lineLimit(1)
                    HStack(spacing: 4) {
                        Circle().fill(device?.isOnline == true ? .online : .offline).frame(width: 6, height: 6)
                        Text(device?.isOnline == true ? "devices.online" : "devices.offline")
                            .font(.caption2).foregroundStyle(.muted)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .photosPicker(
            isPresented: $picking, selection: $photos, matching: .any(of: [.images, .videos]),
            // JPEG and H.264 instead of HEIC and HEVC, which a computer may not be able to open
            preferredItemEncoding: .compatible
        )
        .onChange(of: photos) { sendPhotos() }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { sendDocuments(urls) }
        }
        .alert("chat.importFailed", isPresented: $importFailed) { Button("common.done") {} }
        .quickLookPreview($preview)
        .onAppear { model.openPeer = peer }
        .onDisappear { if model.openPeer == peer { model.openPeer = nil } }
    }

    private var inputBar: some View {
        VStack(spacing: 0) {
            if preparing > 0 {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("chat.preparing").font(.caption).foregroundStyle(.muted)
                }
                .padding(.top, 8)
            }
            HStack(alignment: .bottom, spacing: 8) {
                Menu {
                    Button { picking = true } label: { Label { Text("chat.photos") } icon: { Image(Icon.image.rawValue) } }
                    Button { importing = true } label: { Label { Text("chat.files") } icon: { Image(Icon.file.rawValue) } }
                } label: {
                    IconView(.paperclip, size: 22).frame(width: 40, height: 40).contentShape(.rect)
                }
                .accessibilityLabel("chat.attach")
                MessageField(text: $draft, onPasteFiles: sendPasted)
                    .accessibilityLabel("chat.placeholder")
                    .overlay(alignment: .topLeading) {
                        if draft.isEmpty {
                            Text("chat.placeholder")
                                .foregroundStyle(Color(.placeholderText))
                                .padding(.horizontal, MessageField.insets.left).padding(.vertical, MessageField.insets.top)
                                .allowsHitTesting(false).accessibilityHidden(true)
                        }
                    }
                    .background(.card, in: .rect(cornerRadius: 20))
                    .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(.line) }
                Button(action: sendDraft) {
                    IconView(.send, size: 20)
                        .foregroundStyle(canSend ? .accent : .muted)
                        .frame(width: 40, height: 40)
                        .background(.accentSoft, in: .circle)
                }
                .disabled(!canSend)
                .accessibilityLabel("chat.send")
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
        }
        .background(.bar)
    }

    private var canSend: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private func sendDraft() {
        guard canSend else { return }
        model.sendText(draft, to: peer)
        draft = ""
    }

    private func sendPhotos() {
        guard !photos.isEmpty else { return }
        let items = photos
        photos = []
        prepare {
            var urls: [URL] = []
            for item in items {
                guard let file = try await item.loadTransferable(type: PickedMedia.self) else { throw CocoaError(.fileReadUnknown) }
                urls.append(file.url)
            }
            return urls
        }
    }

    private func sendDocuments(_ sources: [URL]) {
        prepare {
            try await Task.detached { try sources.map(OutgoingFiles.copyDocument) }.value
        }
    }

    private func sendPasted(_ items: [NSItemProvider]) {
        prepare {
            var urls: [URL] = []
            for item in items { urls.append(try await OutgoingFiles.copy(of: item)) }
            return urls
        }
    }

    private func prepare(_ copy: @escaping () async throws -> [URL]) {
        preparing += 1
        Task {
            do { model.sendFiles(try await copy(), to: peer) } catch { importFailed = true }
            preparing -= 1
        }
    }
}

/// A photo or video from the library, copied before the system takes its temporary file back
private struct PickedMedia: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { PickedMedia(url: try OutgoingFiles.copy(of: $0.file)) }
        FileRepresentation(importedContentType: .image) { PickedMedia(url: try OutgoingFiles.copy(of: $0.file)) }
    }
}

private struct MessageRow: View {
    let message: Message
    let progress: Double?
    @Binding var preview: URL?
    @Environment(AppModel.self) private var model
    @State private var copyFailed = false

    private var isMine: Bool { message.direction == .sent }

    var body: some View {
        HStack {
            if isMine { Spacer(minLength: 48) }
            VStack(alignment: isMine ? .trailing : .leading, spacing: 4) {
                bubble
                footer
            }
            if !isMine { Spacer(minLength: 48) }
        }
    }

    @ViewBuilder
    private var bubble: some View {
        switch message.content {
        case .text(let text):
            Text(text)
                .foregroundStyle(.ink)
                .padding(.horizontal, 13).padding(.vertical, 9)
                .background(isMine ? .bubbleMe : .bubbleYou, in: .rect(cornerRadius: 16))
                .contextMenu { Button("chat.copy") { UIPasteboard.general.string = text } }
        case .file(let name, let size, _):
            let url = message.fileURL
            Button { preview = url } label: {
                if let url, message.status == .done, FileKind(name).isImage {
                    Thumbnail(url: url).accessibilityLabel(name)
                } else {
                    fileCard(name, size)
                }
            }
            .buttonStyle(.plain)
            .disabled(url == nil || message.isUnfinished)
            .contextMenu {
                if let url, !message.isUnfinished {
                    if FileKind(name).isImage {
                        Button { copyImage(url) } label: { Label { Text("chat.copyImage") } icon: { Image(Icon.copy.rawValue) } }
                    }
                    ShareLink("chat.share", item: url)
                }
            }
            .alert("chat.copyFailed", isPresented: $copyFailed) { Button("common.done") {} }
        }
    }

    private func copyImage(_ url: URL) {
        Task {
            let item = await Task.detached { Clipboard.pasteboardItem(forImageAt: url) }.value
            if let item { UIPasteboard.general.setItems([item]) } else { copyFailed = true }
        }
    }

    private func fileCard(_ name: String, _ size: Int64) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                IconView(FileKind(name).icon, size: 22)
                    .foregroundStyle(.accent)
                    .frame(width: 38, height: 38)
                    .background(.accentSoft, in: .rect(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.subheadline).foregroundStyle(.ink).lineLimit(2).truncationMode(.middle)
                    Text(size.fileSize).font(.caption).foregroundStyle(.muted)
                }
            }
            if message.status == .transferring { ProgressView(value: progress ?? 0) }
        }
        .padding(11)
        .frame(maxWidth: 260, alignment: .leading)
        .background(isMine ? .bubbleMe : .bubbleYou, in: .rect(cornerRadius: 16))
    }

    private var footer: some View {
        HStack(spacing: 6) {
            Text(message.date, format: .dateTime.hour().minute())
            if let status = message.statusText {
                Text(status).foregroundStyle(message.hasFailed ? .danger : .muted)
            }
            if model.canResend(message) {
                Button("chat.resend") { model.resend(message) }.foregroundStyle(.accent)
            }
        }
        .font(.caption2).foregroundStyle(.muted)
        .padding(.horizontal, 4)
    }
}

/// A picture scaled down as it is read, so a conversation full of photos does not fill the memory
private struct Thumbnail: View {
    let url: URL
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFit()
            } else {
                Color("bubbleYou").frame(width: 200, height: 150)
            }
        }
        .frame(maxWidth: 220, maxHeight: 280)
        .clipShape(.rect(cornerRadius: 14))
        .task(id: url) {
            image = await Task.detached { [url] in
                let options = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true, // the orientation in the file's EXIF data
                    kCGImageSourceThumbnailMaxPixelSize: 840
                ] as CFDictionary
                return CGImageSourceCreateWithURL(url as CFURL, nil)
                    .flatMap { CGImageSourceCreateThumbnailAtIndex($0, 0, options) }
                    .map { UIImage(cgImage: $0) }
            }.value
        }
    }
}
