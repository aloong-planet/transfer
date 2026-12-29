import AloongPlanetUI
import SwiftUI

/// Asks about offered files wherever the user is in the app
struct AsksAboutFiles: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        // Another request can take the place of an answered one, and then has a sheet of its own
        content.sheet(item: .init(get: { model.incoming }, set: { _ in })) { IncomingView(request: $0) }
    }
}

private struct IncomingView: View {
    /// How many files are named (ios-client::REQ-003/AC-01)
    private static let namedFiles = 3

    let request: AppModel.IncomingRequest
    @Environment(AppModel.self) private var model
    @State private var height: CGFloat = 416

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                sender.accessibilityHidden(true)
                Text("incoming.title \(request.sender) \(request.fileNames.count)")
                    .font(.headline).foregroundStyle(.ink).multilineTextAlignment(.center)
                    .accessibilityAddTraits(.isHeader)
                    .padding(.top, 13)
                Text("incoming.size \(request.totalSize.fileSize)").font(.subheadline).foregroundStyle(.inkSecondary).padding(.top, 3)
                files.padding(.top, 16)
                WideButton("incoming.accept") { model.answerIncoming(accept: true) }.padding(.top, 16)
                WideButton("incoming.decline", style: .gray) { model.answerIncoming(accept: false) }.padding(.top, 10)
            }
            .padding(.horizontal, 20).padding(.top, 24)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .presentationDetents([.height(height)])
        .presentationBackground(.card)
        // Only one of the two buttons answers
        .interactiveDismissDisabled()
    }

    @ViewBuilder
    private var sender: some View {
        if let device = model.device(request.peer) {
            device.avatar(size: 60, showsStatus: false)
        } else {
            Avatar(icon: .desktopFilled, tone: .idle, size: 60)
        }
    }

    private var files: some View {
        VStack(spacing: 0) {
            ForEach(Array(request.fileNames.prefix(Self.namedFiles).enumerated()), id: \.offset) { index, name in
                HStack(spacing: 12) {
                    FileTile(name: name)
                    Text(verbatim: name).font(.subheadline.weight(.semibold)).foregroundStyle(.ink)
                        .lineLimit(2).truncationMode(.middle)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .overlay(alignment: .top) { if index > 0 { Rectangle().fill(.line).frame(height: 1).padding(.horizontal, 14) } }
            }
            let more = request.fileNames.count - Self.namedFiles
            if more > 0 {
                Text("incoming.more \(more)").font(.footnote).foregroundStyle(.inkSecondary).padding(.bottom, 12)
            }
        }
        .frame(maxWidth: .infinity)
        .background(.well, in: .rect(cornerRadius: CardGroupMetrics.corner))
    }
}
