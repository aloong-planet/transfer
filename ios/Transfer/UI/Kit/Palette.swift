import SwiftUI

/// The colours of the interface that AloongPlanetUI, which has the others, does not have. Each has its light and dark
/// value in the asset catalog, as does `accent`: the project names it as the colour of what the system draws, and its
/// values are those of the package's `.accent`.
extension ShapeStyle where Self == Color {
    /// The done part of a ring
    static var ringDone: Color { Color("ringDone") }
    /// The part of a ring that is not done yet
    static var ringTrack: Color { Color("ringTrack") }
    static var online: Color { Color("online") }
    /// The online colour as text
    static var onlineInk: Color { Color("onlineInk") }
    static var offline: Color { Color("offline") }
    /// Darkens the foot of a picture under a mark
    static var shade: Color { Color("shade") }
}

/// Two colours that run into each other down a filled shape: `<name>Top` and `<name>Bottom` in the asset catalog.
struct Tone: Equatable {
    let name: String

    var top: Color { Color(name + "Top") }
    var bottom: Color { Color(name + "Bottom") }
    var gradient: LinearGradient {
        LinearGradient(colors: [top, bottom], startPoint: UnitPoint(x: 0.3, y: 0), endPoint: UnitPoint(x: 0.7, y: 1))
    }

    /// For what is switched off or away
    static let idle = Tone(name: "hueIdle")
}

/// The colours things are told apart by.
enum Hue: String, CaseIterable {
    case graphite = "hueGraphite", blue = "hueBlue", teal = "hueTeal", coral = "hueCoral", violet = "hueViolet", amber = "hueAmber"

    var tone: Tone { Tone(name: rawValue) }

    /// The hue with this number, whatever the number
    init(number: Int) {
        let all = Self.allCases
        self = all[(number % all.count + all.count) % all.count]
    }

    /// The number of a hue the fewest of the others have; the first of them when several are as rare
    static func spare(among taken: [Int]) -> Int {
        let counts = allCases.indices.map { hue in taken.count { Hue(number: $0) == allCases[hue] } }
        return counts.firstIndex(of: counts.min() ?? 0) ?? 0
    }
}
