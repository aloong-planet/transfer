import SwiftUI

/// The colours of the interface, each with its light and dark value in the asset catalog. Nothing in this folder
/// knows what the app is about, so that another app can take the folder as it is.
extension ShapeStyle where Self == Color {
    static var appBackground: Color { Color("appBackground") }
    static var ink: Color { Color("ink") }
    static var inkSecondary: Color { Color("inkSecondary") }
    /// Too faint for text: chevrons, placeholders' icons, what is switched off
    static var muted: Color { Color("muted") }
    /// Text and icons that act or stand out
    static var accent: Color { Color("accent") }
    /// A filled mark in the accent: a badge, the done part of a ring
    static var vivid: Color { Color("vivid") }
    static var line: Color { Color("line") }
    /// The plain glass: what the other side said, a field, a card
    static var surface: Color { Color("surface") }
    /// The tinted glass: what is the user's own or chosen
    static var lilac: Color { Color("lilac") }
    static var lilacLine: Color { Color("lilacLine") }
    static var danger: Color { Color("danger") }
    static var online: Color { Color("online") }
    /// The online colour as text
    static var onlineInk: Color { Color("onlineInk") }
    static var offline: Color { Color("offline") }
    /// Icons and text on a tone or on vivid
    static var onTint: Color { Color("onTint") }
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

extension View {
    /// On the tinted glass, with its edge
    func tinted(in shape: some InsettableShape) -> some View {
        background(.lilac, in: shape).overlay { shape.strokeBorder(.lilacLine) }
    }
}
