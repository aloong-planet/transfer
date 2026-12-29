import AloongPlanetUI
import SwiftUI

/// A round picture of a thing: its icon on its tone.
struct Avatar: View {
    /// The dot at the corner
    struct Status {
        let isOn: Bool
        let label: LocalizedStringKey
    }

    let icon: Icon
    let tone: Tone
    var size: CGFloat = 48
    var status: Status?
    /// A ring around it, done this far
    var progress: Double?

    var body: some View {
        IconView(icon, size: size / 2)
            .foregroundStyle(.onAccentSolid)
            .frame(width: size, height: size)
            .background(tone.gradient, in: .circle)
            .overlay { Circle().strokeBorder(LinearGradient(colors: [.onAccentSolid.opacity(0.4), .onAccentSolid.opacity(0)], startPoint: .top, endPoint: .center)) }
            .shadow(color: tone.bottom.opacity(0.26), radius: 4, y: 3)
            .overlay { if let progress { ProgressRing(shape: Circle(), progress: progress).padding(-3.5) } }
            .overlay(alignment: .bottomTrailing) {
                if let status {
                    Circle().fill(status.isOn ? .online : .offline).frame(width: 8, height: 8)
                        .padding(2.5).background(.plainPage, in: .circle)
                        .offset(x: 1, y: 1)
                        .accessibilityElement()
                        .accessibilityLabel(status.label)
                }
            }
    }
}

/// How far something has come, drawn along the edge of a shape.
struct ProgressRing<S: Shape>: View {
    let shape: S
    let progress: Double
    /// Gray while nothing moves
    var isStill = false
    var width: CGFloat = 3

    var body: some View {
        ZStack {
            shape.stroke(.ringTrack, lineWidth: width)
            shape.trim(from: 0, to: min(max(progress, 0), 1))
                .stroke(isStill ? .inkFaint : .ringDone, style: StrokeStyle(lineWidth: width, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .animation(.snappy, value: progress)
        .accessibilityHidden(true)
    }
}
