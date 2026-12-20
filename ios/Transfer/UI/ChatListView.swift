import SwiftUI

struct ChatListView: View {
    @Binding var path: [Route]
    @Binding var adding: Bool
    @Environment(AppModel.self) private var model
    @State private var removing: Device?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if model.startupFailed {
                    Label { Text("devices.startupFailed") } icon: { IconView(.triangleAlert) }
                        .foregroundStyle(.danger).listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
                let chats = model.chats
                if !chats.isEmpty {
                    onlineCount(chats.count { $0.device.isOnline })
                        .listRowSeparator(.hidden).listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 6, trailing: 20))
                }
                ForEach(chats) { chat in
                    NavigationLink(value: Route.conversation(chat.id)) { ChatListRow(chat: chat, isFirst: chat.id == chats.first?.id) }
                        .navigationLinkIndicatorVisibility(.hidden)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 0))
                        .swipeActions {
                            // Asked about first, as the conversation goes with the device
                            Button("devices.remove") { removing = chat.device }.tint(.danger)
                        }
                }
            }
            .listStyle(.plain)
            .environment(\.defaultMinListRowHeight, 0)
            .scrollContentBackground(.hidden)
            .background(.appBackground)
            .overlay { if model.devices.isEmpty && !model.startupFailed { empty } }
            .navigationTitle("chats.title")
            .toolbarTitleDisplayMode(.inlineLarge)
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .conversation(let peer): ChatView(peer: peer)
                case .files(let peer): FilesView(peer: peer)
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { adding = true } label: { IconView(.plus, size: 22).foregroundStyle(.accent) }
                        .buttonStyle(.borderedProminent).buttonBorderShape(.circle).tint(.lilac)
                        .accessibilityLabel("devices.add")
                }
            }
            .confirmationDialog(
                "devices.removeTitle", isPresented: .init(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                titleVisibility: .visible, presenting: removing
            ) { device in
                Button("devices.remove", role: .destructive) { model.removeDevice(device) }
            } message: { _ in Text("devices.removeMessage") }
        }
    }

    private func onlineCount(_ count: Int) -> some View {
        HStack(spacing: 6) {
            Circle().fill(count > 0 ? .online : .offline).frame(width: 7, height: 7)
            Text(count > 0 ? "chats.online \(count)" : "chats.noneOnline")
        }
        .font(.footnote).foregroundStyle(.inkSecondary)
        .accessibilityElement(children: .combine)
    }

    private var empty: some View {
        VStack(spacing: 16) {
            IconView(.radar, size: 48).foregroundStyle(.muted)
            Text("devices.emptyTitle").font(.headline)
            Text("devices.emptyMessage").font(.subheadline).foregroundStyle(.inkSecondary).multilineTextAlignment(.center)
            Button("devices.add") { adding = true }
                .buttonStyle(.borderedProminent).buttonBorderShape(.capsule).controlSize(.large)
        }
        .padding(32)
    }
}

private struct ChatListRow: View {
    let chat: Chat
    let isFirst: Bool
    @Environment(AppModel.self) private var model

    private var isOnline: Bool { chat.device.isOnline }
    private var isUnread: Bool { chat.unread > 0 }

    /// How far the file under way has come
    private var progress: Double? {
        guard let message = chat.shown, message.status == .transferring, message.fileName != nil else { return nil }
        if case .downloading(let fraction) = model.taking[message.id] { return fraction }
        return model.progress[message.id] ?? 0
    }

    var body: some View {
        HStack(spacing: 16) {
            chat.device.avatar(progress: progress)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(chat.device.name).font(.headline).foregroundStyle(.ink).lineLimit(1)
                    Spacer(minLength: 0)
                    if let date = chat.lastDate {
                        Text(DayText.short(date)).font(.footnote).fontWeight(isUnread ? .semibold : .regular)
                            .foregroundStyle(isUnread ? .accent : .inkSecondary).fixedSize()
                    }
                }
                HStack(spacing: 6) {
                    preview.font(.subheadline).lineLimit(1)
                    Spacer(minLength: 0)
                    if isUnread {
                        Text(chat.unread, format: .number)
                            .font(.caption.bold()).foregroundStyle(.onTint)
                            .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 20)
                            .background(.vivid, in: .capsule)
                    }
                }
                .frame(minHeight: 20)
            }
            .padding(.vertical, 14).padding(.trailing, 20)
        }
        // From under the picture to the edge of the screen
        .overlay(alignment: .top) { if !isFirst { Rectangle().fill(.line).frame(height: 1) } }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var preview: some View {
        if let message = chat.shown {
            switch (message.status, message.direction) {
            case (.transferring, .sent) where model.taking[message.id].isDownloading:
                // In place of the file's percentage (ios-client::REQ-009/AC-05)
                let percent = (progress ?? 0).formatted(.percent.precision(.fractionLength(0)))
                Text("chats.downloading \(percent) \(message.summary)").foregroundStyle(.accent)
            case (.transferring, let direction) where message.fileName != nil:
                let percent = (model.progress[message.id] ?? 0).formatted(.percent.precision(.fractionLength(0)))
                Text(direction == .sent ? "chats.sending \(percent) \(message.summary)" : "chats.receiving \(percent) \(message.summary)")
                    .foregroundStyle(.accent)
            case (.awaitingAnswer, _):
                Text("chats.awaiting \(message.summary)").foregroundStyle(.accent)
            case (.failed, let direction), (.receiveFailed, let direction), (.declined, let direction), (.expired, let direction):
                HStack(spacing: 5) {
                    IconView(.circleAlert, size: 15)
                    Text(direction == .sent ? "chats.notSent \(message.summary)" : "chats.notReceived \(message.summary)")
                }
                .foregroundStyle(.danger)
            default:
                HStack(spacing: 5) {
                    if let name = message.fileName {
                        let isImage = FileKind(name).isImage
                        IconView(isImage ? .image : FileKind(name).icon, size: 15)
                        if isImage { Text("chats.photo") } else { Text(name).truncationMode(.middle) }
                    } else {
                        Text(message.summary)
                    }
                }
                .fontWeight(isUnread ? .medium : .regular)
                .foregroundStyle(isUnread ? .ink : .inkSecondary)
            }
        } else {
            HStack(spacing: 0) {
                if let model = chat.device.model { Text(verbatim: isOnline ? "\(model) · " : model) }
                if isOnline { Text("chats.ready") }
            }
            .foregroundStyle(.inkSecondary)
        }
    }
}

private extension Message {
    var fileName: String? {
        if case .file(let name, _, _) = content { name } else { nil }
    }

    /// One line for a list: the file's name or the text
    var summary: String {
        switch content {
        case .file(let name, _, _): name
        case .text(let text): text.split(whereSeparator: \.isNewline).joined(separator: " ")
        }
    }
}

struct AddDeviceView: View {
    let onAdded: (String) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var failure: LocalizedStringKey?
    @State private var connecting: Task<Void, Never>?
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("add.placeholder", text: $text)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .focused($focused).submitLabel(.join).onSubmit(connect)
                        .accessibilityIdentifier("address")
                } footer: {
                    VStack(alignment: .leading, spacing: 8) {
                        if let failure { Text(failure).foregroundStyle(.danger) }
                        Text("add.help")
                    }
                }
            }
            .navigationTitle("devices.add")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("common.cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if connecting != nil { ProgressView() } else {
                        Button("add.connect", action: connect).disabled(text.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear { focused = true }
        .onDisappear { connecting?.cancel() }
        .modifier(IncomingAlert())
    }

    private func connect() {
        guard connecting == nil else { return }
        guard let input = HostInput(text) else {
            failure = "add.invalid"
            return
        }
        failure = nil
        connecting = Task {
            do {
                let peer = try await model.addDevice(input)
                if !Task.isCancelled {
                    dismiss()
                    onAdded(peer)
                }
            } catch {
                failure = switch error as? SendFailure {
                case .localNetworkDenied: "failed.localNetworkDenied"
                case .noWiFi: "failed.noWiFi"
                case .protocolMismatch, .certificate, .peerError: "add.notTransfer"
                default: "add.unreachable"
                }
            }
            connecting = nil
        }
    }
}
