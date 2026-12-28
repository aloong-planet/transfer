import AloongPlanetUI
import SwiftUI

/// The text field of a conversation. SwiftUI's own pastes a copied file as nothing or as its text, and offers no way
/// to handle the paste before iOS 27.
struct MessageField: UIViewRepresentable {
    static let insets = UIEdgeInsets(top: 12, left: 16, bottom: 12, right: 16)
    private static let maxLines: CGFloat = 6

    @Binding var text: String
    let onPasteFiles: ([NSItemProvider]) -> Void
    let onFocus: () -> Void

    func makeUIView(context: Context) -> PastingTextView {
        let view = PastingTextView()
        view.delegate = context.coordinator
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(.ink)
        view.backgroundColor = .clear
        view.textContainerInset = Self.insets
        view.textContainer.lineFragmentPadding = 0
        return view
    }

    func updateUIView(_ view: PastingTextView, context: Context) {
        context.coordinator.text = $text
        context.coordinator.onFocus = onFocus
        view.onPasteFiles = onPasteFiles
        if view.text != text { view.text = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: PastingTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0, let font = uiView.font else { return nil }
        let height = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let limit = font.lineHeight * Self.maxLines + Self.insets.top + Self.insets.bottom
        return CGSize(width: width, height: min(height, limit).rounded(.up))
    }

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var text: Binding<String>
        var onFocus: () -> Void = {}
        init(text: Binding<String>) { self.text = text }
        func textViewDidChange(_ view: UITextView) { text.wrappedValue = view.text }
        func textViewDidBeginEditing(_ view: UITextView) { onFocus() }
    }
}

final class PastingTextView: UITextView {
    var onPasteFiles: ([NSItemProvider]) -> Void = { _ in }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), UIPasteboard.general.numberOfItems > 0 { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        let files = Clipboard.files(in: UIPasteboard.general.itemProviders)
        if files.isEmpty { super.paste(sender) } else { onPasteFiles(files) }
    }
}
