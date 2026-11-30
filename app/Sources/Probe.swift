// Markers for the offscreen checks. SwiftUI builds no accessibility tree for a view that is never on screen, so every
// text and control the app draws carries a small NSView behind it (ProbeView) that says what it is, what it shows and,
// for a control, the very closure the control runs. The checks walk the hosting view's NSView tree for them, the way
// the old checks walked NSTextField and NSButton: only what the view tree really drew is found. A probe takes no
// click, draws nothing and is hidden from accessibility.
import AppKit
import SwiftUI

final class ProbeView: NSView {
    enum Role: String { case text, button, toggle, field, drop, tile }
    var role: Role = .text
    /// A text's string, a button's title, a switch's name, a drop target's or tile's name.
    var label = ""
    /// Accessibility help the view carries (a card's raw policy reason).
    var help: String?
    var enabled = true
    /// A switch's state.
    var on: Bool?
    /// The face a text is set in, so a check can measure whether its frame holds it.
    var font: NSFont?
    /// A text set in more than one face (a Fact's label and value), measured as drawn.
    var styled: NSAttributedString?
    var lineLimit: Int?
    /// "filled", "plain", "quiet": how a button is drawn.
    var style: String?
    var action: (() -> Void)?
    var submit: ((String) -> Void)?
    var drop: ((String) -> Bool)?
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func isAccessibilityElement() -> Bool { false }
    /// What a click does: nothing when the control is disabled, as with an NSButton.
    func press() { if enabled { action?() } }
    /// The height the text needs at the width it was given, set in its own face.
    var needed: NSSize {
        guard let text = styled ?? font.map({ NSAttributedString(string: label, attributes: [.font: $0]) }) else { return .zero }
        if lineLimit == 1 { return text.size() }
        return text.boundingRect(with: NSSize(width: bounds.width + 0.5, height: 100_000),
                                 options: [.usesLineFragmentOrigin, .usesFontLeading]).size
    }
    /// Whether the frame holds the whole text: no line cut off at the bottom, no single line cut at the side.
    var fits: Bool {
        let need = needed
        return bounds.width > 0 && bounds.height > 0 && ceil(need.height) <= bounds.height + 2
            && (lineLimit != 1 || ceil(need.width) <= bounds.width + 2)
    }
}

struct ProbeTag: NSViewRepresentable {
    var role: ProbeView.Role
    var label: String
    var help: String? = nil
    var enabled = true
    var on: Bool? = nil
    var font: NSFont? = nil
    var styled: NSAttributedString? = nil
    var lineLimit: Int? = nil
    var style: String? = nil
    var action: (() -> Void)? = nil
    var submit: ((String) -> Void)? = nil
    var drop: ((String) -> Bool)? = nil
    func makeNSView(context: Context) -> ProbeView { ProbeView() }
    func updateNSView(_ view: ProbeView, context: Context) {
        view.role = role; view.label = label; view.help = help; view.enabled = enabled; view.on = on
        view.font = font; view.styled = styled; view.lineLimit = lineLimit; view.style = style
        view.action = action; view.submit = submit; view.drop = drop
    }
}

extension View {
    func probe(_ tag: ProbeTag) -> some View {
        background(tag.allowsHitTesting(false).accessibilityHidden(true))
    }
}

/// Every NSView under `view`, depth first, in drawing order.
func viewDescendants(_ view: NSView) -> [NSView] { view.subviews.flatMap { [$0] + viewDescendants($0) } }
func probes(in view: NSView) -> [ProbeView] { viewDescendants(view).compactMap { $0 as? ProbeView } }
