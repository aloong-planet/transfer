import AloongPlanetUI
import PhotosUI
import QuickLook
import SwiftUI

struct ChatView: View {
    let peer: String
    @Environment(AppModel.self) private var model
    @State private var draft = ""
    @State private var picking = false
    @State private var importing = false
    /// Chosen in the whole library, and sent at once
    @State private var photos: [PhotosPickerItem] = []
    /// Chosen among the latest photos, and sent with the send button
    @State private var picked: [PhotosPickerItem] = []
    @State private var showsTray = false
    /// Files being copied out of the photo library or the Files app
    @State private var preparing = 0
    @State private var importFailed = false
    @State private var preview: URL?

    var body: some View {
        let conversation = model.conversation(with: peer)
        let device = model.device(peer)
        ScrollView {
            LazyVStack(spacing: 8) {
                ForEach(conversation.places, id: \.self) { place in
                    // One view for each message, whatever it shows: SwiftUI would otherwise make all of them to count them
                    VStack(spacing: 8) {
                        if let row = model.row(place, in: conversation) {
                            if row.showsTime {
                                Text(verbatim: "\(DayText.day(row.message.date)) \(DayText.time(row.message.date))")
                                    .font(.caption).foregroundStyle(.inkSecondary)
                                    .padding(.top, 10).padding(.bottom, 2)
                            }
                            MessageRow(row: row, progress: model.progress[row.id], preview: $preview)
                        }
                    }
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .background(.plainPage)
        .overlay {
            if conversation.places.isEmpty {
                VStack(spacing: 12) {
                    IconView(.messageCircle, size: 40)
                    Text("chat.empty").font(.subheadline)
                }
                .foregroundStyle(.inkSecondary)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { inputBar }
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                let isOnline = device?.isOnline == true
                HStack(spacing: 9) {
                    device?.avatar(size: 34, showsStatus: false)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(device?.name ?? "").font(.headline).foregroundStyle(.ink).lineLimit(1)
                        HStack(spacing: 5) {
                            Circle().fill(isOnline ? .online : .offline).frame(width: 7, height: 7)
                            Text(isOnline ? "devices.online" : "devices.offline")
                        }
                        .font(.caption).foregroundStyle(isOnline ? .onlineInk : .inkSecondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            ToolbarItem(placement: .topBarTrailing) {
                NavigationLink(value: Route.files(peer)) { IconView(.inbox, size: 21) }
                    .tint(.accent)
                    .accessibilityLabel("chat.deviceFiles")
            }
        }
        .photosPicker(
            isPresented: $picking, selection: $photos, matching: .any(of: [.images, .videos]),
            preferredItemEncoding: .current, photoLibrary: .shared()
        )
        .onChange(of: photos) {
            guard !photos.isEmpty else { return }
            sendPhotos(photos)
            photos = []
            closeTray()
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            sendDocuments(urls)
            closeTray()
        }
        .alert("chat.importFailed", isPresented: $importFailed) { Button("common.done") {} }
        .quickLookPreview($preview)
        .onAppear { model.openPeer = peer }
        .onDisappear { if model.openPeer == peer { model.openPeer = nil } }
    }

    private var inputBar: some View {
        VStack(spacing: 0) {
            // Files being copied, or picked items the system picker hands over (ios-client::REQ-002/AC-10)
            if preparing > 0 || model.handingOver[peer] != nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("chat.preparing").font(.caption).foregroundStyle(.inkSecondary)
                }
                .padding(.top, 8)
            }
            HStack(alignment: .bottom, spacing: 8) {
                RoundButton(showsTray ? "common.close" : "chat.attach", icon: Image(.plus), .pale) {
                    if showsTray { return closeTray() }
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                    withAnimation(.snappy) { showsTray = true }
                }
                .rotationEffect(.degrees(showsTray ? 45 : 0))
                HStack(alignment: .bottom, spacing: 0) {
                    MessageField(text: $draft, onPasteFiles: sendPasted, onFocus: closeTray)
                        .accessibilityLabel("chat.placeholder")
                        .overlay(alignment: .topLeading) {
                            if draft.isEmpty {
                                Text("chat.placeholder")
                                    .foregroundStyle(.inkSecondary)
                                    .padding(.leading, MessageField.insets.left).padding(.vertical, MessageField.insets.top)
                                    .allowsHitTesting(false).accessibilityHidden(true)
                            }
                        }
                    Button(action: send) { IconView(.send, size: 20) }
                        .buttonStyle(SendButtonStyle())
                        .disabled(!canSend)
                        .accessibilityLabel("chat.send")
                        .accessibilityShowsLargeContentViewer { Label { Text("chat.send") } icon: { Image(.send) } }
                        .padding(1)
                }
                .clearGlass(in: .rect(cornerRadius: 23))
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            if showsTray { tray.transition(.move(edge: .bottom).combined(with: .opacity)) }
        }
        .background(.plainPage)
        // Messages fade out before they reach the field
        .background(alignment: .top) {
            LinearGradient(colors: [.plainPage.opacity(0), .plainPage], startPoint: .top, endPoint: .bottom)
                .frame(height: 16).offset(y: -16).allowsHitTesting(false)
        }
    }

    /// The system's own picker; with the shared library its items carry their identifiers, so that what the app may
    /// read is taken from the library itself (ios-client::REQ-002/AC-08)
    private var tray: some View {
        VStack(spacing: 12) {
            PhotosPicker(
                selection: $picked, selectionBehavior: .continuousAndOrdered, matching: .any(of: [.images, .videos]),
                preferredItemEncoding: .current, photoLibrary: .shared()
            ) { EmptyView() }
                .photosPickerStyle(.compact)
                .photosPickerDisabledCapabilities(.selectionActions)
                .photosPickerAccessoryVisibility(.hidden)
                .frame(height: 150)
            HStack(spacing: 10) {
                WideButton("chat.allPhotos", icon: Image(.image), style: .gray) { picking = true }
                WideButton("chat.files", icon: Image(.folderOpen), style: .gray) { importing = true }
            }
            .padding(.horizontal, 12)
        }
        .padding(.vertical, 12)
        .background(.plainPage, ignoresSafeAreaEdges: .bottom)
        .overlay(alignment: .top) { Rectangle().fill(.line).frame(height: 1) }
    }

    private func closeTray() {
        picked = []
        withAnimation(.snappy) { showsTray = false }
    }

    private var hasText: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var canSend: Bool { hasText || !picked.isEmpty }

    private func send() {
        if hasText { model.sendText(draft, to: peer) }
        draft = ""
        if !picked.isEmpty { sendPhotos(picked) }
        if showsTray { closeTray() }
    }

    private func sendPhotos(_ items: [PhotosPickerItem]) {
        let picks = items.map { item in
            (item: item.itemIdentifier, handOver: { () async throws -> URL in
                guard let file = try await item.loadTransferable(type: PickedMedia.self) else { throw CocoaError(.fileReadUnknown) }
                return file.url
            })
        }
        Task {
            do { try await model.sendPicked(picks, to: peer) } catch { importFailed = true }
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
        FileRepresentation(importedContentType: .image) { PickedMedia(url: try LibraryMedia.copyPhoto($0.file)) }
    }
}

private struct MessageRow: View {
    let row: ConversationRow
    let progress: Double?
    @Binding var preview: URL?
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize

    private var message: Message { row.message }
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
                .padding(.horizontal, 15).padding(.vertical, 10)
                .modifier(Bubble(isMine: isMine))
                .contextMenu { Button("chat.copy") { UIPasteboard.general.string = text } }
        case .file(let name, let size, let path):
            let url = message.fileURL
            Button { preview = url } label: {
                if let url, message.status == .done, FileKind(name).isImage {
                    Thumbnail(url: url).accessibilityLabel(name)
                } else {
                    // A sent item never taken from the library has no size yet (ios-client::REQ-002/AC-08)
                    fileCard(name, message.direction == .sent && path == nil ? nil : size)
                }
            }
            .buttonStyle(BubbleButtonStyle())
            .disabled(url == nil || message.isUnfinished)
            .modifier(FileMenu(url: message.isUnfinished ? nil : url))
        }
    }

    /// The share of an item's download from iCloud, which the card's ring shows in place of the transfer's
    private var downloaded: Double? {
        if case .downloading(let fraction) = model.taking[message.id] { fraction } else { nil }
    }

    private func fileCard(_ name: String, _ size: Int64?) -> some View {
        let state = cardState(size)
        // Beside the name there is no room for it at the accessibility sizes
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 1)) : AnyLayout(HStackLayout(spacing: 11))
        return HStack(spacing: 11) {
            FileTile(name: name, ring: state.ring)
            layout {
                VStack(alignment: .leading, spacing: 1) {
                    Text(name).font(.subheadline).fontWeight(.semibold).foregroundStyle(.ink).lineLimit(2).truncationMode(.middle)
                    if let line = state.line { line.font(.footnote).foregroundStyle(state.done == nil ? .inkSecondary : .accent) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let done = state.done {
                    Text(done, format: .percent.precision(.fractionLength(0)))
                        .font(.footnote.weight(.semibold).monospacedDigit()).foregroundStyle(.accent).fixedSize()
                }
            }
        }
        // Room for the ring around the tile
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(width: 262)
        .modifier(Bubble(isMine: isMine))
    }

    /// What a file's card says under the name, how far the file has come, and the ring around its icon
    private func cardState(_ size: Int64?) -> (line: Text?, done: Double?, ring: FileTile.Ring?) {
        let shownSize = (size ?? 0).fileSize
        if message.status == .waiting {
            // A waiting file keeps its bar where it stopped (transfer-chat::REQ-012/AC-01)
            return (Text("status.waiting"), nil, .waiting(downloaded ?? progress ?? 0))
        }
        if case .downloading(let fraction) = model.taking[message.id] {
            // Only once the library stated the item is not on the phone (ios-client::REQ-002/AC-09)
            return (Text("chat.downloading"), fraction, .moving(fraction))
        }
        let isMoving = message.status == .transferring
        if model.taking[message.id] != nil { return (Text("status.preparing"), nil, isMoving ? .busy : nil) }
        if isMoving && model.preparing.contains(message.id) {
            // Read for its hash before its request goes out (transfer-chat::REQ-017/AC-01). Taken from the library, its
            // size is known from here (ios-client::REQ-002/AC-08)
            return (message.libraryItem == nil ? Text("status.preparing") : Text("status.preparingSize \(shownSize)"), nil, .busy)
        }
        if isMoving {
            let done = progress ?? 0
            return (Text(isMine ? "chat.sending \(shownSize)" : "chat.receiving \(shownSize)"), done, .moving(done))
        }
        return (size == nil ? nil : Text(shownSize), nil, nil)
    }

    @ViewBuilder
    private var footer: some View {
        if model.canCancel(message) {
            // A waiting file, on both sides (transfer-chat::REQ-012/AC-06), and a picked item while it is taken from the
            // library (ios-client::REQ-002/AC-12); its card says which
            Button { model.cancel(message) } label: {
                // Easier to hit than the text is tall, as 重新发送 / Send again
                Text("common.cancel").fontWeight(.semibold).padding(12).contentShape(.rect)
            }
            .foregroundStyle(.accent).padding(-12)
            .font(.caption)
            .padding(.horizontal, 4)
        } else if let status = row.showsDelivered ? "status.delivered" : message.statusText {
            HStack(spacing: 4) {
                if row.showsDelivered {
                    IconView(.check, size: 13)
                } else if message.hasFailed {
                    IconView(.circleAlert, size: 13)
                }
                Text(status)
                if model.canResend(message) {
                    Button { model.resend(message) } label: {
                        // Easier to hit than the text is tall, without pushing the next message away
                        Text("chat.resend").fontWeight(.semibold).padding(12).contentShape(.rect)
                    }
                    .foregroundStyle(.accent).padding(-12).padding(.leading, 6)
                }
            }
            .font(.caption).foregroundStyle(message.hasFailed ? .danger : .inkSecondary)
            .padding(.horizontal, 4)
        }
    }
}

/// The send button inside the message field: a circle of 36 points to the eye, 44 to the finger
private struct SendButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(isEnabled ? .accent : .inkFaint)
            .frame(width: 36, height: 36)
            .background {
                if isEnabled { Color.clear.paleGlass(in: Circle()) } else { Circle().fill(.inkFaint.opacity(0.25)) }
            }
            .scaleEffect(configuration.isPressed ? 1.07 : 1)
            .animation(.snappy, value: configuration.isPressed)
            .frame(width: 44, height: 44)
            .contentShape(.rect)
    }
}

/// What the user said on pale glass, what the other side said on gray
private struct Bubble: ViewModifier {
    let isMine: Bool

    func body(content: Content) -> some View {
        if isMine {
            content.paleGlass(in: .bubble(isMine: true))
        } else {
            content.background(.bubble, in: .bubble(isMine: false))
        }
    }
}

/// Unlike the plain style, leaves a file that can't be opened yet in its full colours
private struct BubbleButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.7 : 1)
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
                Color.bubble.frame(width: 200, height: 150)
            }
        }
        .frame(maxWidth: 220, maxHeight: 280)
        .clipShape(.rect(cornerRadius: 22))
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
