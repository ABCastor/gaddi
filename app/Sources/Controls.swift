// The parts every tab is built from, after Crossfeed's Tiles.swift, SettingsPane.swift and MenuViews.swift: the tile,
// the text, the buttons, the switch, the flags, the section titles and the footer rows. Each carries its probe.
import AppKit
import SwiftUI

/// The card: opaque tile colour (so a lifted tile covers what it passes over), a hairline edge, 8 pt corners.
struct TileChrome<Content: View>: View {
    var vertical: CGFloat = 10
    var tint: Color? = nil
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(.horizontal, 12).padding(.vertical, vertical)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .background(RoundedRectangle(cornerRadius: Metrics.radius).fill(CF.tile))
            .overlay(RoundedRectangle(cornerRadius: Metrics.radius).strokeBorder(tint ?? CF.tileEdge, lineWidth: tint == nil ? 0.5 : 1))
    }
}

/// Words, wrapping to as many lines as they need. The probe measures them in the same face.
struct Words: View {
    let text: String
    var size: CGFloat = 12
    var weight: CF.Weight = .regular
    var color: Color = CF.ink
    var help: String? = nil
    var lines: Int? = nil
    var code = false
    var figures = false

    init(_ text: String, size: CGFloat = 12, weight: CF.Weight = .regular, color: Color = CF.ink, help: String? = nil,
         lines: Int? = nil, code: Bool = false, figures: Bool = false) {
        self.text = text; self.size = size; self.weight = weight; self.color = color; self.help = help
        self.lines = lines; self.code = code; self.figures = figures
    }

    var body: some View {
        let shown = Text(text).font(code ? CF.code(size) : CF.face(size, weight)).foregroundStyle(color)
        Group {
            if figures { shown.monospacedDigit() } else { shown }
        }
        .lineLimit(lines)
        .fixedSize(horizontal: lines == 1, vertical: true)
        .textSelection(.enabled)
        .accessibilityHint(help.map { Text($0) } ?? Text(""))
        // The probe measures in the face as drawn: tabular figures are wider or narrower than the proportional ones,
        // so a time such as 04:48 would otherwise be measured on a different width than it was laid out on.
        .probe(ProbeTag(role: .text, label: text, help: help,
                        font: code ? CF.nsCode(size) : figures ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight.ns) : CF.nsFace(size, weight),
                        lineLimit: lines))
    }
}

/// A label and a value on one line of a card: "Why  “…” (the agent's words)".
struct Fact: View {
    let label: String
    let value: String
    var quiet = false
    var code = false

    var body: some View {
        let name = Text(label + "  ").font(CF.face(12, .semibold)).foregroundStyle(CF.quiet)
        let shown = Text(value).font(code ? CF.code(11.5) : CF.face(12)).foregroundStyle(quiet ? CF.quiet : CF.ink)
        return Text("\(name)\(shown)")
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
            .probe(ProbeTag(role: .text, label: label + "  " + value, font: code ? CF.nsCode(11.5) : CF.nsFace(12), styled: {
                let text = NSMutableAttributedString(string: label + "  ", attributes: [.font: CF.nsFace(12, .semibold)])
                text.append(NSAttributedString(string: value, attributes: [.font: code ? CF.nsCode(11.5) : CF.nsFace(12)]))
                return text
            }()))
    }
}

/// A script on a card: its label, then the script set in the fixed-pitch face, wrapped only where a token ends (after a
/// space or punctuation such as . ( ) , ; =), never inside a name. A token wider than the line wraps on its own row.
/// The characters shown are exactly the script's: nothing is inserted to make the breaks.
struct ScriptFact: View {
    let label: String
    let value: String

    static let breakAfter = Set(" \t.,;:()[]{}=+!?&|<>/")
    static func tokens(_ text: String) -> [String] {
        var out: [String] = [], current = ""
        for character in text {
            current.append(character)
            if breakAfter.contains(character) { out.append(current); current = "" }
        }
        if !current.isEmpty { out.append(current) }
        return out
    }

    var body: some View {
        TokenFlow {
            Text(label + "  ").font(CF.face(12, .semibold)).foregroundStyle(CF.quiet)
            ForEach(Array(Self.tokens(value).enumerated()), id: \.offset) { _, token in
                Text(token).font(CF.code(11.5)).foregroundStyle(CF.ink)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(label): \(value)")
        .probe(ProbeTag(role: .text, label: label + "  " + value, font: CF.nsCode(11.5), styled: {
            let text = NSMutableAttributedString(string: label + "  ", attributes: [.font: CF.nsFace(12, .semibold)])
            text.append(NSAttributedString(string: value, attributes: [.font: CF.nsCode(11.5)]))
            return text
        }()))
    }
}

/// Left to right, a new row when the next piece does not fit; a piece wider than a row gets rows of its own.
struct TokenFlow: Layout {
    var rowSpacing: CGFloat = 1
    private func place(_ width: CGFloat, _ subviews: Subviews) -> (frames: [CGRect], size: CGSize) {
        var frames: [CGRect] = [], x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            var size = view.sizeThatFits(.unspecified)
            if size.width > width {
                if x > 0 { x = 0; y += row + rowSpacing; row = 0 }
                size = view.sizeThatFits(ProposedViewSize(width: width, height: nil))
                frames.append(CGRect(x: 0, y: y, width: width, height: size.height))
                y += size.height + rowSpacing; widest = width
                continue
            }
            if x > 0 && x + size.width > width + 0.5 { x = 0; y += row + rowSpacing; row = 0 }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
            x += size.width; row = max(row, size.height); widest = max(widest, x)
        }
        return (frames, CGSize(width: widest, height: y + row))
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? Metrics.panelWidth - 2 * Metrics.edge
        let laid = place(width, subviews)
        return CGSize(width: proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? laid.size.width, height: laid.size.height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let laid = place(bounds.width, subviews)
        for (view, frame) in zip(subviews, laid.frames) {
            view.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), anchor: .topLeading,
                       proposal: ProposedViewSize(width: frame.width, height: frame.height))
        }
    }
}

/// Buttons. Filled terracotta is the user's own hand: a decision he signs. Plain is Crossfeed's grey button; quiet is
/// a teal link for the choice that should not be pressed by habit.
struct GButton: View {
    enum Style: String { case filled, plain, quiet }
    let title: String
    var style: Style = .plain
    var symbol: String? = nil
    var enabled = true
    var help: String? = nil
    let action: () -> Void
    @State private var hovering = false

    init(_ title: String, style: Style = .plain, symbol: String? = nil, enabled: Bool = true, help: String? = nil,
         action: @escaping () -> Void) {
        self.title = title; self.style = style; self.symbol = symbol; self.enabled = enabled; self.help = help; self.action = action
    }

    private var fill: Color {
        switch style {
        case .filled: return hovering ? CF.humanPressed : CF.human
        case .plain: return hovering ? CF.buttonHover : CF.button
        case .quiet: return hovering ? CF.hover : .clear
        }
    }
    private var ink: Color {
        switch style {
        case .filled: return CF.onWarm
        case .plain: return CF.ink
        case .quiet: return CF.machineText
        }
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let symbol { Image(systemName: symbol).font(.system(size: 11, weight: .medium)) }
                // A quiet choice may name a whole site: it wraps rather than cut the site short.
                Text(title).font(CF.face(12, style == .filled ? .semibold : .medium)).lineLimit(style == .quiet ? 3 : 1)
                    .multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(ink)
            .padding(.horizontal, style == .quiet ? 6 : 10).padding(.vertical, style == .quiet ? 4 : 0).frame(minHeight: 26)
            .background(RoundedRectangle(cornerRadius: 6).fill(fill))
            .contentShape(Rectangle())
            .opacity(enabled ? 1 : 0.45)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .onHover { hovering = enabled && $0 }
        .help(help ?? "")
        .accessibilityLabel(title)
        .probe(ProbeTag(role: .button, label: title, help: help, enabled: enabled,
                        font: CF.nsFace(12, style == .filled ? .semibold : .medium), lineLimit: style == .quiet ? nil : 1,
                        style: style.rawValue, action: action))
    }
}

/// Crossfeed's switch: teal when on (it runs without asking). A switch turned on and not saved yet keeps its teal
/// under a hatch, the way Crossfeed draws allowance that is not yet spent.
struct SwitchView: View {
    let on: Bool
    var pending = false

    var body: some View {
        ZStack(alignment: on ? .trailing : .leading) {
            Capsule().fill(on ? CF.machine : CF.ink.opacity(0.18)).frame(width: 30, height: 18)
            if pending && on {
                Hatch().fill(CF.hatch).clipShape(Capsule()).frame(width: 30, height: 18)
            }
            Circle().fill(Color.white).frame(width: 14, height: 14).padding(2)
                .shadow(color: .black.opacity(0.12), radius: 0.5, y: 0.5)
        }
        .frame(width: 30, height: 18)
        .animation(CF.animation, value: on)
    }
}

/// Diagonal stripes, 3 pt apart.
struct Hatch: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        var x = -rect.height
        while x < rect.width {
            path.move(to: CGPoint(x: x, y: rect.maxY)); path.addLine(to: CGPoint(x: x + rect.height, y: rect.minY))
            path.addLine(to: CGPoint(x: x + rect.height + 1.4, y: rect.minY)); path.addLine(to: CGPoint(x: x + 1.4, y: rect.maxY))
            path.closeSubpath()
            x += 4
        }
        return path
    }
}

/// A switch with its name for the screen reader; the tile it sits in names it for the eye.
struct GSwitch: View {
    let name: String
    let on: Bool
    var pending = false
    var enabled = true
    let set: (Bool) -> Void

    var body: some View {
        let flip = { set(!on) }
        Button(action: flip) {
            SwitchView(on: on, pending: pending).frame(width: 44, height: 30).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.45)
        .accessibilityLabel(name)
        .accessibilityValue(on ? (pending ? "on, not saved" : "on") : "off")
        .accessibilityAddTraits(.isButton)
        .probe(ProbeTag(role: .toggle, label: name, enabled: enabled, on: on, action: flip))
    }
}

/// A small counted mark beside a name (Crossfeed's flags): how often something asked, how many sites, a sandbox.
struct Flag: View {
    enum Tone { case hand, machine, spare, quiet }
    let text: String
    var tone: Tone = .quiet

    private var ink: Color {
        switch tone { case .hand: return CF.humanText; case .machine: return CF.machineText; case .spare: return CF.betweenText; case .quiet: return CF.quiet }
    }
    private var wash: Color {
        switch tone { case .hand: return CF.humanWash; case .machine: return CF.machine.opacity(0.11); case .spare: return CF.betweenWash; case .quiet: return CF.hover }
    }

    var body: some View {
        Text(text).font(CF.face(10.5, .semibold)).monospacedDigit().foregroundStyle(ink).lineLimit(1).fixedSize()
            .padding(.horizontal, 5).frame(height: 17)
            .background(RoundedRectangle(cornerRadius: 4).fill(wash))
            .probe(ProbeTag(role: .text, label: text, font: CF.nsFace(10.5, .semibold), lineLimit: 1))
    }
}

/// A group's name over its tiles, as Crossfeed titles a tile's rows.
struct SectionTitle: View {
    let text: String
    var trailing: String? = nil
    /// What is staged in the group, as a terracotta flag beside the saved count.
    var note: String? = nil
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Words(text, size: 12, weight: .semibold, color: CF.quiet, lines: 1)
            Spacer(minLength: 4)
            if let trailing { Words(trailing, size: 11, color: CF.faint, lines: 1, figures: true) }
            if let note { Flag(text: note, tone: .hand) }
        }
        .padding(.horizontal, 4).padding(.top, 10).padding(.bottom, 4)
    }
}

/// A quiet icon button (header and site rows).
struct IconButton: View {
    let symbol: String
    let label: String
    var enabled = true
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11, weight: .medium))
                .foregroundStyle(hovering ? CF.ink : CF.quiet)
                .frame(width: 24, height: 22)
                .background(RoundedRectangle(cornerRadius: 5).fill(hovering ? CF.hover : Color.clear))
                .contentShape(Rectangle())
                .opacity(enabled ? 1 : 0.4)
        }
        .buttonStyle(.plain).disabled(!enabled)
        .onHover { hovering = enabled && $0 }
        .help(label)
        .accessibilityLabel(label)
        .probe(ProbeTag(role: .button, label: label, enabled: enabled, action: action))
    }
}

/// Footer rows inside the panel's own surface (Crossfeed's ActionRow): the row turns teal under the pointer.
struct ActionRow: View {
    let symbol: String?
    let title: String
    var shortcut: String? = nil
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if let symbol { Image(systemName: symbol).font(.system(size: 12)).frame(width: 16) }
                Text(title).font(CF.face(13)).lineLimit(1)
                Spacer(minLength: 0)
                if let shortcut { Text(shortcut).font(CF.face(12)).foregroundStyle(hovering ? Color.white.opacity(0.8) : CF.quiet) }
            }
            .foregroundStyle(hovering ? Color.white : CF.ink)
            .padding(.horizontal, 10).padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 5).fill(hovering ? CF.machine : Color.clear))
            .padding(.horizontal, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .accessibilityLabel(title)
        .probe(ProbeTag(role: .button, label: title, action: action))
    }
}

/// An address typed in by the user, with its button. Return submits too.
struct SiteField: View {
    let placeholder: String
    let button: String
    var symbol: String? = nil
    var enabled = true
    let submit: (String) -> Void
    @State private var text = ""

    var body: some View {
        let send = { let value = text; text = ""; submit(value) }
        HStack(spacing: 6) {
            TextField(placeholder, text: $text)
                .textFieldStyle(.plain).font(CF.face(12))
                .padding(.horizontal, 8).frame(height: 26)
                .background(RoundedRectangle(cornerRadius: 6).fill(CF.surface))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(CF.rule, lineWidth: 1))
                .onSubmit(send)
                .disabled(!enabled)
                .accessibilityLabel(placeholder)
                .probe(ProbeTag(role: .field, label: placeholder, enabled: enabled, submit: submit))
            GButton(button, style: .plain, symbol: symbol, enabled: enabled && !text.trimmingCharacters(in: .whitespaces).isEmpty, action: send)
        }
    }
}

/// Words for a calm state line at the top of a tab: disconnected, the key missing, an error.
struct StateLine: View {
    let text: String
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Triangle().fill(CF.human).frame(width: 8, height: 7).accessibilityHidden(true)
            Words(text, size: 12, weight: .medium, color: CF.humanText)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Metrics.radius).fill(CF.humanWash))
    }
}

struct Triangle: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: rect.midX, y: rect.minY)); p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.minX, y: rect.maxY)); p.closeSubpath()
        return p
    }
}
