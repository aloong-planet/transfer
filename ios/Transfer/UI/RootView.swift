import SwiftUI

enum Route: Hashable {
    case conversation(String)
    /// What one device sent
    case files(String)
}

struct RootView: View {
    private enum Section { case chats, files, settings }

    @Environment(AppModel.self) private var model
    @State private var section = Section.chats
    @State private var path: [Route] = []
    @State private var adding = false

    var body: some View {
        TabView(selection: $section) {
            // The chosen one is filled
            Tab("chats.title", image: icon(.chats, .messageCircle, .messageCircleFilled), value: .chats) {
                ChatListView(path: $path, adding: $adding)
            }
            .badge(model.chats.reduce(0) { $0 + $1.unread })
            Tab("files.title", image: icon(.files, .inbox, .inboxFilled), value: .files) { NavigationStack { FilesView() } }
            Tab("settings.title", image: icon(.settings, .settings, .settingsFilled), value: .settings) { SettingsView() }
        }
        .sheet(isPresented: $adding) { AddDeviceView { path = [.conversation($0)] } }
        .sheet(isPresented: .init(get: { model.asksForName }, set: { if !$0 { model.nameAsked() } })) { NamePhoneView() }
        .modifier(AsksAboutFiles())
        .onChange(of: model.requestedPeer, initial: true) {
            guard let peer = model.requestedPeer else { return }
            model.requestedPeer = nil
            adding = false
            section = .chats
            if model.device(peer) != nil { path = [.conversation(peer)] }
        }
    }

    private func icon(_ tab: Section, _ plain: Icon, _ chosen: Icon) -> String { (section == tab ? chosen : plain).rawValue }
}
