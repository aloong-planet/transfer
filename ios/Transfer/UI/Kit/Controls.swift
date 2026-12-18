import SwiftUI

/// A round button's face on the tinted glass
struct RoundIcon: View {
    let icon: Icon
    var size: CGFloat = 22
    /// Plain glass and a faint icon, for a button that can't be used now
    var isDimmed = false

    var body: some View {
        IconView(icon, size: size)
            .foregroundStyle(isDimmed ? .muted : .accent)
            .frame(width: 44, height: 44)
            .background { if isDimmed { Circle().fill(.surface) } else { Color.clear.tinted(in: Circle()) } }
    }
}

/// One of a row of choices, of which one is chosen
struct Chip: View {
    let title: LocalizedStringKey
    let isChosen: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            // As wide as when chosen, so the others stay where they are
            Text(title).fontWeight(.semibold).hidden()
                .overlay { Text(title).fontWeight(isChosen ? .semibold : .medium) }
                .font(.subheadline).foregroundStyle(isChosen ? .accent : .ink).fixedSize()
                .padding(.horizontal, 15).frame(height: 34)
                .background { if isChosen { Color.clear.tinted(in: Capsule()) } else { Capsule().fill(.surface) } }
                .padding(.vertical, 5).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}

/// A group of rows on the plain glass
struct Card<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 0) { content }
            .frame(maxWidth: .infinity)
            .background(.surface, in: .rect(cornerRadius: 18))
    }
}

/// A row of a card: an icon on its colour, what the row is, and what stands at its end
struct CardRow<Trailing: View>: View {
    let title: LocalizedStringKey
    let icon: Icon
    let color: Color
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack(spacing: 12) {
            IconView(icon, size: 17).foregroundStyle(.onTint)
                .frame(width: 30, height: 30)
                .background(color, in: .rect(cornerRadius: 9))
            Text(title).foregroundStyle(.ink)
            Spacer(minLength: 8)
            trailing
        }
        .padding(.horizontal, 14).frame(minHeight: 52)
        .contentShape(.rect)
    }
}

/// The mark at the end of a row that leads on
struct Chevron: View {
    var body: some View { IconView(.chevronRight, size: 16).foregroundStyle(.muted) }
}

/// The corners of a message: round, but for the one at the foot on its sender's side
extension Shape where Self == UnevenRoundedRectangle {
    static func bubble(mine: Bool) -> UnevenRoundedRectangle {
        .rect(topLeadingRadius: 20, bottomLeadingRadius: mine ? 20 : 6, bottomTrailingRadius: mine ? 6 : 20, topTrailingRadius: 20)
    }
}
