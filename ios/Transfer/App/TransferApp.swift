import SwiftUI

@main
struct TransferApp: App {
    @State private var model = AppModel(usesMulticast: !TransferApp.isSet("TRANSFER_QUIET"))
    @Environment(\.scenePhase) private var phase

    /// Test seams, read in debug builds only. TRANSFER_QUIET keeps the app from announcing itself on the LAN;
    /// TRANSFER_TEST_HOST leaves the network to the unit tests that run inside the app.
    private static func isSet(_ name: String) -> Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment[name] != nil
        #else
        false
        #endif
    }

    var body: some Scene {
        WindowGroup {
            DeviceListView()
                .environment(model)
                .tint(.accent)
                .onChange(of: phase, initial: true) {
                    if Self.isSet("TRANSFER_TEST_HOST") { return }
                    switch phase {
                    case .active: model.enterForeground()
                    case .background: model.enterBackground()
                    default: break
                    }
                }
        }
    }
}
