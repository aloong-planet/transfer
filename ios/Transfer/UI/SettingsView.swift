import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    thisPhone.padding(.bottom, 8)
                    Card {
                        NavigationLink { RenameView() } label: {
                            CardRow(title: "settings.name", icon: .pencil, color: .vivid) {
                                Text(verbatim: model.deviceName).foregroundStyle(.inkSecondary).lineLimit(1)
                                Chevron()
                            }
                        }
                        .buttonStyle(.plain)
                    }
                    note("settings.nameHelp")
                    Card {
                        CardRow(title: "settings.autoAccept", icon: .download, color: Color("tileGreen")) {
                            Toggle("settings.autoAccept", isOn: $model.autoAccept).labelsHidden().tint(.vivid)
                        }
                    }
                    note("settings.autoAcceptHelp")
                    Card {
                        Button {
                            // The Files app, opened at this app's folder
                            var folder = URLComponents(url: AppFolders.received, resolvingAgainstBaseURL: false)
                            folder?.scheme = "shareddocuments"
                            if let url = folder?.url { openURL(url) }
                        } label: {
                            CardRow(title: "settings.openFiles", icon: .folderOpen, color: Color("tileBlue")) { Chevron() }
                        }
                        .buttonStyle(.plain)
                    }
                    note("settings.foregroundHelp")
                }
                .padding(.horizontal, 16).padding(.top, 6).padding(.bottom, 16)
            }
            .background(.appBackground)
            .navigationTitle("settings.title")
            .toolbarTitleDisplayMode(.inlineLarge)
        }
    }

    private func note(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.footnote).foregroundStyle(.inkSecondary).padding(.horizontal, 16).padding(.bottom, 6)
    }

    private var thisPhone: some View {
        HStack(spacing: 16) {
            IconView(.phoneFilled, size: 32).foregroundStyle(.accent)
                .frame(width: 64, height: 64)
                .tinted(in: Circle())
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: model.deviceName).font(.title3.bold()).foregroundStyle(.ink)
                HStack(spacing: 0) {
                    Text("settings.thisPhone")
                    if let address = model.ownAddress {
                        Text(verbatim: " · \(address)").textSelection(.enabled)
                            .accessibilityLabel(Text("settings.address") + Text(verbatim: " \(address)"))
                    }
                }
                .font(.subheadline).foregroundStyle(.inkSecondary)
            }
            Spacer(minLength: 0)
        }
        .padding(18)
        .background(.surface, in: .rect(cornerRadius: 24))
    }
}

private struct RenameView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @FocusState private var focused: Bool

    var body: some View {
        Form {
            Section {
                TextField("settings.name", text: $name)
                    .focused($focused).submitLabel(.done).onSubmit { dismiss() }
                    .accessibilityIdentifier("phoneName")
                    .listRowBackground(Color.surface)
            } footer: { Text("settings.nameHelp") }
        }
        .scrollContentBackground(.hidden)
        .background(.appBackground)
        .navigationTitle("settings.name")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            name = model.deviceName
            focused = true
        }
        .onDisappear { model.rename(name) }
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
