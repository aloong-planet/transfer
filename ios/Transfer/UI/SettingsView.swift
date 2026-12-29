import AloongPlanetUI
import SwiftUI

struct SettingsView: View {
    private enum Page { case name }

    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            ScrollView {
                VStack(spacing: CardGroupMetrics.spacing) {
                    thisPhone
                    CardGroup(note: "settings.receivingHelp") {
                        LinkRow("settings.name", icon: RowIcon(Image(.pencil), .violet), value: model.deviceName, to: Page.name)
                        ToggleRow(
                            "settings.autoAccept", note: "settings.autoAcceptHelp", icon: RowIcon(Image(.download), .green),
                            isOn: $model.autoAccept
                        )
                        LinkRow(
                            "settings.receivedFiles", icon: RowIcon(Image(.folderOpen), .blue), value: String(localized: "settings.filesApp"),
                            action: openReceivedFiles
                        )
                    }
                }
                .padding(.horizontal, CardGroupMetrics.margin).padding(.top, 6).padding(.bottom, 16)
            }
            .background(.groupedPage)
            .navigationTitle("settings.title")
            .toolbarTitleDisplayMode(.inlineLarge)
            .navigationDestination(for: Page.self) { _ in RenameView() }
        }
    }

    /// In the Files app, opened at this app's folder
    private func openReceivedFiles() {
        var folder = URLComponents(url: AppFolders.received, resolvingAgainstBaseURL: false)
        folder?.scheme = "shareddocuments"
        if let url = folder?.url { openURL(url) }
    }

    private var thisPhone: some View {
        CardGroup {
            HStack(spacing: 16) {
                IconView(.phoneFilled, size: 32).foregroundStyle(.accent)
                    .frame(width: 64, height: 64)
                    .paleGlass(in: Circle())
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
        }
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
                    .listRowBackground(Color.card)
            } footer: { Text("settings.nameHelp") }
        }
        .scrollContentBackground(.hidden)
        .background(.groupedPage)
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
        .modifier(AsksAboutFiles())
    }
}
