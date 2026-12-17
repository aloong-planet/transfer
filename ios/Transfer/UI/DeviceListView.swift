import SwiftUI

struct DeviceListView: View {
    @Environment(AppModel.self) private var model
    @State private var path: [String] = []
    @State private var adding = false
    @State private var showingSettings = false
    @State private var removing: Device?

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if model.startupFailed {
                    Label { Text("devices.startupFailed") } icon: { IconView(.triangleAlert) }
                        .foregroundStyle(.danger)
                }
                section("devices.online", model.devices.filter(\.isOnline))
                section("devices.offline", model.devices.filter { !$0.isOnline })
            }
            .overlay { if model.devices.isEmpty && !model.startupFailed { empty } }
            .navigationTitle(Text(verbatim: "Transfer"))
            .navigationDestination(for: String.self) { ChatView(peer: $0) }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { showingSettings = true } label: { IconView(.settings, size: 22) }
                        .accessibilityLabel("settings.title")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { adding = true } label: { IconView(.plus, size: 22) }
                        .accessibilityLabel("devices.add")
                }
            }
        }
        .sheet(isPresented: $adding) { AddDeviceView { path = [$0] } }
        .sheet(isPresented: $showingSettings) { SettingsView() }
        .sheet(isPresented: .init(get: { model.asksForName }, set: { if !$0 { model.nameAsked() } })) { NamePhoneView() }
        .modifier(IncomingAlert())
        .onChange(of: model.requestedPeer, initial: true) {
            guard let peer = model.requestedPeer else { return }
            model.requestedPeer = nil
            (adding, showingSettings) = (false, false)
            if model.device(peer) != nil { path = [peer] }
        }
    }

    @ViewBuilder
    private func section(_ title: LocalizedStringKey, _ devices: [Device]) -> some View {
        if !devices.isEmpty {
            Section(title) {
                ForEach(devices.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }) { device in
                    NavigationLink(value: device.fingerprint) { DeviceRow(device: device, unread: model.unread(device)) }
                        .swipeActions {
                            // Asked about first, as the conversation goes with the device
                            Button("devices.remove") { removing = device }.tint(.danger)
                        }
                }
            }
            .confirmationDialog(
                "devices.removeTitle", isPresented: .init(
                    get: { removing.map { item in devices.contains { $0.id == item.id } } ?? false },
                    set: { if !$0 { removing = nil } }
                ), titleVisibility: .visible, presenting: removing
            ) { device in
                Button("devices.remove", role: .destructive) { model.removeDevice(device) }
            } message: { _ in Text("devices.removeMessage") }
        }
    }

    private var empty: some View {
        VStack(spacing: 16) {
            IconView(.radar, size: 44).foregroundStyle(.muted)
            Text("devices.emptyTitle").font(.headline)
            Text("devices.emptyMessage").font(.subheadline).foregroundStyle(.inkSecondary).multilineTextAlignment(.center)
            Button("devices.add") { adding = true }.buttonStyle(.borderedProminent)
        }
        .padding(32)
    }
}

private struct DeviceRow: View {
    let device: Device
    let unread: Int

    var body: some View {
        HStack(spacing: 12) {
            IconView(device.icon, size: 22)
                .foregroundStyle(device.isOnline ? .accent : .muted)
                .frame(width: 40, height: 40)
                .background(.accentSoft, in: .rect(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 2) {
                Text(device.name).lineLimit(1).foregroundStyle(device.isOnline ? .ink : .muted)
                HStack(spacing: 5) {
                    Circle().fill(device.isOnline ? .online : .offline).frame(width: 7, height: 7)
                    Text(verbatim: [device.model, device.address].compactMap(\.self).joined(separator: " · "))
                        .font(.caption).foregroundStyle(.muted).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if unread > 0 {
                Text(unread, format: .number)
                    .font(.caption2.bold()).foregroundStyle(.white)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(.danger, in: .capsule)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// Asks about offered files wherever the user is in the app
struct IncomingAlert: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.alert(
            "incoming.title", isPresented: .init(get: { model.incoming != nil }, set: { _ in }), presenting: model.incoming
        ) { _ in
            Button("incoming.decline", role: .cancel) { model.answerIncoming(accept: false) }
            Button("incoming.accept") { model.answerIncoming(accept: true) }
        } message: { request in
            let names = request.fileNames.prefix(3).joined(separator: "\n") + (request.fileNames.count > 3 ? "\n…" : "")
            Text("incoming.message \(request.sender) \(request.fileNames.count) \(request.totalSize.fileSize) \(names)")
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

/// Asked once, at the first start: iOS does not tell an app what the owner called the phone
struct NamePhoneView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(text: $name) { Text(verbatim: model.deviceName) }
                        .focused($focused).submitLabel(.done).onSubmit { dismiss() }
                        .accessibilityIdentifier("phoneName")
                } footer: { Text("name.help \(model.deviceName)") }
            }
            .navigationTitle("name.title")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("common.done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .onAppear { focused = true }
        .onDisappear { model.rename(name) }
        .modifier(IncomingAlert())
    }
}

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var name = ""

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Form {
                Section {
                    TextField("settings.name", text: $name).onSubmit(saveName)
                    if let address = model.ownAddress {
                        LabeledContent("settings.address") { Text(verbatim: address).textSelection(.enabled) }
                    }
                } header: { Text("settings.thisDevice") } footer: { Text("settings.nameHelp") }
                Section {
                    Toggle("settings.autoAccept", isOn: $model.autoAccept)
                    Button {
                        // The Files app, opened at this app's folder
                        var folder = URLComponents(url: AppFolders.received, resolvingAgainstBaseURL: false)
                        folder?.scheme = "shareddocuments"
                        if let url = folder?.url { openURL(url) }
                    } label: {
                        Label { Text("settings.openFiles") } icon: { IconView(.folderOpen) }
                    }
                } header: { Text("settings.receiving") } footer: { Text("settings.foregroundHelp") }
            }
            .navigationTitle("settings.title")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("common.done") { dismiss() } } }
        }
        .onAppear { name = model.deviceName }
        .onDisappear(perform: saveName)
        .modifier(IncomingAlert())
    }

    private func saveName() {
        model.rename(name)
        name = model.deviceName
    }
}
