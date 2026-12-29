import AloongPlanetUI
import QuickLook
import QuickLookThumbnailing
import SwiftUI
import UniformTypeIdentifiers

/// The files in the receive folder: all of them, or the ones one device sent.
struct FilesView: View {
    var peer: String?
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase
    /// Nil until the folder was read
    @State private var files: [ReceivedFile]?
    @State private var category = FileCategory.all
    @State private var query = ""
    @State private var preview: URL?

    /// The folder is read again when a file arrives, and when the user comes back, perhaps from the Files app
    private struct Reason: Equatable {
        let received: Int
        let phase: ScenePhase
    }

    private struct Day: Identifiable {
        let id: Date
        var files: [ReceivedFile]
    }

    var body: some View {
        Group {
            if let files, !files.isEmpty {
                list(files)
                    .safeAreaInset(edge: .top, spacing: 0) { categories }
                    .searchable(
                        text: $query, placement: .navigationBarDrawer(displayMode: .always),
                        prompt: peer == nil ? "files.search" : "files.searchName"
                    )
                    .autocorrectionDisabled()
            } else if files != nil {
                placeholder("files.empty", .inbox)
            } else {
                Color.clear
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.plainPage)
        .navigationTitle(peer.flatMap { model.device($0)?.name }.map { Text("files.from \($0)") } ?? Text("files.title"))
        .toolbarTitleDisplayMode(peer == nil ? .inlineLarge : .inline)
        .toolbarVisibility(peer == nil ? .automatic : .hidden, for: .tabBar)
        .quickLookPreview($preview)
        .task(id: Reason(received: model.receivedFiles, phase: phase)) {
            let messages = model.messages, peer = peer
            files = await Task.detached {
                ReceivedFile.list(in: AppFolders.received, messages: messages).filter { peer == nil || $0.peer == peer }
            }.value
        }
    }

    @ViewBuilder
    private func list(_ files: [ReceivedFile]) -> some View {
        let days = days(files.filter { category.includes($0) && matches($0) })
        if days.isEmpty {
            placeholder(query.isEmpty ? "files.noneOfKind" : "files.noMatch", .inbox)
        } else if category == .media {
            ScrollView {
                LazyVGrid(columns: Array(repeating: GridItem(spacing: 3), count: 4), spacing: 3) {
                    ForEach(days) { day in
                        Section {
                            ForEach(day.files) { file in button(file) { MediaCell(file: file) } }
                        } header: { dayHeader(day).padding(.leading, 2).padding(.bottom, 2) }
                    }
                }
                .padding(.horizontal, 16).padding(.bottom, 16)
            }
        } else {
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(days) { day in
                        dayHeader(day).padding(.leading, 22)
                        ForEach(day.files) { file in
                            button(file) { row(file, isFirst: file.id == day.files.first?.id) }
                        }
                    }
                }
                .padding(.bottom, 16)
            }
        }
    }

    private func dayHeader(_ day: Day) -> some View {
        Text(DayText.day(day.id, wide: true)).font(.footnote).fontWeight(.semibold).foregroundStyle(.inkSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 14).padding(.bottom, 4)
    }

    private func button(_ file: ReceivedFile, @ViewBuilder label: () -> some View) -> some View {
        Button { preview = file.url } label: { label().contentShape(.rect) }
            .buttonStyle(.plain)
            .modifier(FileMenu(url: file.url))
    }

    private func row(_ file: ReceivedFile, isFirst: Bool) -> some View {
        HStack(spacing: 14) {
            if file.isPicture {
                FileThumbnail(url: file.url, side: 40).clipShape(.rect(cornerRadius: 12))
            } else {
                FileTile(name: file.name)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(file.name).fontWeight(.medium).foregroundStyle(.ink).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                    Text(DayText.time(file.date)).font(.footnote).foregroundStyle(.inkSecondary).fixedSize()
                }
                HStack(spacing: 5) {
                    if peer == nil, let sender = file.peer.flatMap({ model.device($0) }) {
                        Circle().fill(sender.tone.bottom).frame(width: 8, height: 8)
                        Text(verbatim: sender.name).lineLimit(1)
                        Text(verbatim: "·")
                    }
                    Text(verbatim: file.size.fileSize).fixedSize()
                }
                .font(.footnote).foregroundStyle(.inkSecondary)
            }
        }
        .padding(.vertical, 11).padding(.trailing, 20)
        // From under the picture to the edge of the screen
        .overlay(alignment: .top) { if !isFirst { Rectangle().fill(.line).frame(height: 1) } }
        .padding(.leading, 22)
        .accessibilityElement(children: .combine)
    }

    private var categories: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(FileCategory.allCases, id: \.self) { item in
                    Chip(item.title, isChosen: item == category) { category = item }
                }
            }
            .padding(.horizontal, 16)
        }
        .padding(.vertical, 3)
        .background(.plainPage)
    }

    private func placeholder(_ text: LocalizedStringKey, _ icon: Icon) -> some View {
        VStack(spacing: 12) {
            IconView(icon, size: 40).foregroundStyle(.inkFaint)
            Text(text).font(.subheadline).foregroundStyle(.inkSecondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func sender(_ file: ReceivedFile) -> String? { file.peer.flatMap { model.device($0)?.name } }

    private func matches(_ file: ReceivedFile) -> Bool {
        let query = query.trimmingCharacters(in: .whitespaces)
        return query.isEmpty || file.name.localizedStandardContains(query)
            || peer == nil && sender(file)?.localizedStandardContains(query) == true
    }

    private func days(_ files: [ReceivedFile]) -> [Day] {
        files.reduce(into: []) { days, file in
            let day = Calendar.current.startOfDay(for: file.date)
            if days.last?.id == day { days[days.count - 1].files.append(file) } else { days.append(Day(id: day, files: [file])) }
        }
    }
}

private extension FileCategory {
    var title: LocalizedStringKey {
        switch self {
        case .all: "files.all"
        case .media: "files.media"
        case .documents: "files.documents"
        case .other: "files.other"
        }
    }
}

private extension ReceivedFile {
    /// Among the photos and videos, also the formats that have no icon of their own, such as TIFF
    var isPicture: Bool {
        FileKind(name).isImage || UTType(filenameExtension: url.pathExtension)?.conforms(to: .image) == true
    }
}

private struct MediaCell: View {
    let file: ReceivedFile

    var body: some View {
        GeometryReader { space in FileThumbnail(url: file.url, side: space.size.width) }
            .aspectRatio(1, contentMode: .fit)
            .overlay(alignment: .bottomLeading) {
                if !file.isPicture {
                    IconView(.fileVideo, size: 16).foregroundStyle(.onAccentSolid).padding(.leading, 6).padding(.bottom, 5)
                        .frame(maxWidth: .infinity, minHeight: 34, alignment: .bottomLeading)
                        .background(LinearGradient(colors: [.shade.opacity(0), .shade], startPoint: .top, endPoint: .bottom))
                }
            }
            .clipShape(.rect(cornerRadius: 6))
            .accessibilityElement()
            .accessibilityLabel(file.name)
    }
}

/// A square cut from the picture iOS makes of the file, or its icon when iOS makes none
private struct FileThumbnail: View {
    let url: URL
    let side: CGFloat
    @Environment(\.displayScale) private var scale
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                let kind = FileKind(url.lastPathComponent)
                Rectangle().fill(kind.tone.gradient)
                IconView(kind.icon, size: min(side * 0.52, 28)).foregroundStyle(.onAccentSolid)
            }
        }
        .frame(width: side, height: side)
        .clipped()
        .task(id: url) {
            let request = QLThumbnailGenerator.Request(
                // The long side of a 2:1 picture still fills the square
                fileAt: url, size: CGSize(width: side * 2, height: side * 2), scale: scale, representationTypes: .thumbnail
            )
            image = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request).uiImage
        }
    }
}
