// Gaddi's look, copied from Crossfeed's menu bar app (same author, Apache 2.0; its views are ported from CodexBar,
// MIT, Copyright (c) 2026 Peter Steinberger, see NOTICE). Paper and ink; tiles on a sunk ground; the system face with
// tabular figures. Colour keeps Crossfeed's meaning: teal is the machine acting on its own (what runs without asking),
// terracotta is the hand (what asks the user, what is waiting, what he signs), olive is spare ground (test zones).
import AppKit
import SwiftUI

enum CF {
    static func dynamic(light: UInt32, dark: UInt32) -> NSColor {
        NSColor(name: nil) { appearance in
            let hex = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255,
                           blue: CGFloat(hex & 255) / 255, alpha: 1)
        }
    }
    static func rgba(_ light: (UInt32, CGFloat), _ dark: (UInt32, CGFloat)) -> NSColor {
        NSColor(name: nil) { appearance in
            let (hex, alpha) = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255,
                           blue: CGFloat(hex & 255) / 255, alpha: alpha)
        }
    }

    static let paperNS = dynamic(light: 0xFAF9F4, dark: 0x1B1A17)
    static let sunkNS = dynamic(light: 0xEFEDE6, dark: 0x131210)
    static let tileNS = dynamic(light: 0xFFFFFF, dark: 0x22211D)
    static let inkNS = dynamic(light: 0x14130F, dark: 0xECE9E2)
    static let quietNS = dynamic(light: 0x5E594E, dark: 0xB4AFA6)
    static let faintNS = dynamic(light: 0x8A8478, dark: 0x8C877E)
    static let ruleNS = dynamic(light: 0xE2DDD2, dark: 0x36332D)
    static let ruleStrongNS = dynamic(light: 0x8C877C, dark: 0x777268)
    static let surfaceNS = dynamic(light: 0xF1EEE6, dark: 0x2C2A25)
    static let tileEdgeNS = rgba((0x14130F, 0.07), (0xECE9E2, 0.06))
    static let machineNS = dynamic(light: 0x006770, dark: 0x00858F)
    static let machineTextNS = dynamic(light: 0x006770, dark: 0x5DB3BA)
    static let humanNS = dynamic(light: 0xC4552A, dark: 0xD9693D)
    static let humanPressedNS = dynamic(light: 0xA8461F, dark: 0xC85B31)
    static let humanTextNS = dynamic(light: 0xA2441F, dark: 0xEC9672)
    static let humanWashNS = rgba((0xC4552A, 0.10), (0xD9693D, 0.16))
    static let betweenNS = dynamic(light: 0x667D2F, dark: 0x8FA84F)
    static let betweenTextNS = dynamic(light: 0x4F6322, dark: 0xB3C97A)
    static let betweenWashNS = rgba((0x667D2F, 0.12), (0x8FA84F, 0.16))
    static let hatchNS = rgba((0xFFFFFF, 0.34), (0x1B1A17, 0.30))
    static let buttonNS = dynamic(light: 0xEAE7DE, dark: 0x34322D)
    static let buttonHoverNS = dynamic(light: 0xE0DCD1, dark: 0x3E3B35)
    static let hoverNS = rgba((0x14130F, 0.06), (0xECE9E2, 0.07))
    static let liftShadowNS = rgba((0x14130F, 0.16), (0x000000, 0.6))
    /// Paper that does not follow the theme: the label on the terracotta button, and the halo on a page capture,
    /// which is light whatever the Mac is set to.
    static let onWarmNS = dynamic(light: 0xFAF9F4, dark: 0xFAF9F4)

    static let paper = Color(nsColor: paperNS)
    static let sunk = Color(nsColor: sunkNS)
    static let tile = Color(nsColor: tileNS)
    static let ink = Color(nsColor: inkNS)
    static let quiet = Color(nsColor: quietNS)
    static let faint = Color(nsColor: faintNS)
    static let rule = Color(nsColor: ruleNS)
    static let ruleStrong = Color(nsColor: ruleStrongNS)
    static let surface = Color(nsColor: surfaceNS)
    static let tileEdge = Color(nsColor: tileEdgeNS)
    static let machine = Color(nsColor: machineNS)
    static let machineText = Color(nsColor: machineTextNS)
    static let human = Color(nsColor: humanNS)
    static let humanPressed = Color(nsColor: humanPressedNS)
    static let humanText = Color(nsColor: humanTextNS)
    static let humanWash = Color(nsColor: humanWashNS)
    static let between = Color(nsColor: betweenNS)
    static let betweenText = Color(nsColor: betweenTextNS)
    static let betweenWash = Color(nsColor: betweenWashNS)
    static let hatch = Color(nsColor: hatchNS)
    static let button = Color(nsColor: buttonNS)
    static let buttonHover = Color(nsColor: buttonHoverNS)
    static let hover = Color(nsColor: hoverNS)
    static let liftShadow = Color(nsColor: liftShadowNS)
    static let onWarm = Color(nsColor: onWarmNS)

    /// The system face, as Crossfeed's -apple-system. Figures take tabular digits so times line up.
    enum Weight { case regular, medium, semibold
        var font: Font.Weight { self == .regular ? .regular : self == .medium ? .medium : .semibold }
        var ns: NSFont.Weight { self == .regular ? .regular : self == .medium ? .medium : .semibold }
    }
    static func face(_ size: CGFloat, _ weight: Weight = .regular) -> Font { .system(size: size, weight: weight.font) }
    /// The same face as AppKit draws it: what the probes measure a text against.
    static func nsFace(_ size: CGFloat, _ weight: Weight = .regular) -> NSFont { .systemFont(ofSize: size, weight: weight.ns) }
    /// Code (a script on a card) in the system monospaced face; nothing else is set in it.
    static func code(_ size: CGFloat) -> Font { .system(size: size, design: .monospaced) }
    static func nsCode(_ size: CGFloat) -> NSFont { .monospacedSystemFont(ofSize: size, weight: .regular) }

    /// A short crossfade and a few points of slide; none when the system asks for less motion.
    static var reducedMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    static var animation: Animation? { reducedMotion ? nil : .easeOut(duration: 0.18) }
    /// Release, cancel and a keyboard move settle on Crossfeed's curve: 200 ms, cubic-bezier(.2, .8, .2, 1).
    static var settle: Animation { .timingCurve(0.2, 0.8, 0.2, 1, duration: reducedMotion ? 0.15 : 0.2) }
}

/// Widths and gaps, Crossfeed's numbers where it has one. The panel is wider than Crossfeed's 310 because a card's
/// lasting choice names a whole site on one button.
enum Metrics {
    static let panelWidth: CGFloat = 360
    static let gap: CGFloat = 6
    static let edge: CGFloat = 8
    static let horizontal: CGFloat = 16
    static let radius: CGFloat = 8
    /// The window shows two columns from this width on.
    static let wide: CGFloat = 700
}

/// The menu-bar mark: the browser window an agent works in, with the agent's dot inside it. Drawn as a template so
/// macOS tints it for the menu bar it lands in.
enum StatusMark {
    static func image() -> NSImage {
        let size = NSSize(width: 18, height: 16)
        let mark = NSImage(size: size, flipped: false) { _ in
            let window = NSBezierPath(roundedRect: NSRect(x: 1.5, y: 1.5, width: 15, height: 13), xRadius: 3, yRadius: 3)
            window.lineWidth = 1.4
            NSColor.black.setStroke(); window.stroke()
            let bar = NSBezierPath()
            bar.move(to: NSPoint(x: 1.8, y: 11)); bar.line(to: NSPoint(x: 16.2, y: 11))
            bar.lineWidth = 1.2; bar.stroke()
            NSBezierPath(ovalIn: NSRect(x: 7, y: 4.4, width: 4.2, height: 4.2)).fill()
            return true
        }
        mark.isTemplate = true
        mark.accessibilityDescription = "Gaddi"
        return mark
    }
}
