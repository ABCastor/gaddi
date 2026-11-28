import AppKit
import CoreText

/// The approval panel's visual system: Castor's paper, ink and two hues. The warm
/// terracotta is the human (the decision, the mark on the page); the cold teal is the
/// machine (the agent asking). Body text is always ink.
enum Palette {
    private static func tone(_ light: UInt32, _ dark: UInt32) -> NSColor {
        func rgb(_ hex: UInt32) -> NSColor {
            NSColor(srgbRed: CGFloat(hex >> 16 & 0xff) / 255, green: CGFloat(hex >> 8 & 0xff) / 255,
                    blue: CGFloat(hex & 0xff) / 255, alpha: 1)
        }
        return NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? rgb(dark) : rgb(light)
        }
    }
    static let paper = tone(0xFAF9F4, 0x141311)
    static let ink = tone(0x14130F, 0xE9E6DF)
    static let inkSoft = tone(0x54534E, 0xA29F9A)
    static let rule = tone(0xCBCAC5, 0x383633)
    static let ruleStrong = tone(0xA3A29D, 0x585652)
    static let human = tone(0xC4552A, 0xC4552A)
    static let humanPressed = tone(0xA8461F, 0xD7663A)
    static let machine = tone(0x006770, 0x00858F)
    static let washHuman = tone(0xF7EAE2, 0x221914)
    /// Paper that does not follow the theme: it sits on the fixed terracotta, and on
    /// captures of web pages, which are light whatever the Mac is set to.
    static let onWarm = tone(0xFAF9F4, 0xFAF9F4)
}

/// Bundled faces (SIL OFL, notices in Resources/Fonts/OFL.txt). Every face falls back
/// to the system font, so a missing file changes the look, never the function.
enum Typeface {
    static func register(_ directory: URL?) {
        guard let directory, let files = try? FileManager.default.contentsOfDirectory(at: directory,
            includingPropertiesForKeys: nil) else { return }
        for file in files where file.pathExtension == "ttf" {
            CTFontManagerRegisterFontsForURL(file as CFURL, .process, nil)
        }
    }
    private static func face(_ name: String, _ size: CGFloat, _ axes: [UInt32: CGFloat], fallback: NSFont) -> NSFont {
        let variation = Dictionary(uniqueKeysWithValues: axes.map { (NSNumber(value: $0.key), NSNumber(value: Double($0.value))) })
        let descriptor = NSFontDescriptor(fontAttributes: [.name: name,
            NSFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String): variation])
        // A varied instance reports its own generated name, so availability is
        // checked against the registered face rather than the resolved one.
        guard NSFont(name: name, size: size) != nil, let font = NSFont(descriptor: descriptor, size: size) else { return fallback }
        return font
    }
    private static let weight: UInt32 = 0x7767_6874, opticalSize: UInt32 = 0x6f70_737a
    static func heading(_ size: CGFloat) -> NSFont {
        face("Literata-Regular", size, [weight: 520, opticalSize: size], fallback: .systemFont(ofSize: size, weight: .semibold))
    }
    static func interface(_ size: CGFloat, _ value: CGFloat = 400) -> NSFont {
        face("CommissionerThin-Regular", size, [weight: value], fallback: .systemFont(ofSize: size))
    }
    static func figures(_ size: CGFloat) -> NSFont {
        face("MartianMonoSemiExpanded-Regular", size, [weight: 420], fallback: .monospacedDigitSystemFont(ofSize: size, weight: .regular))
    }
}

/// A flat, rounded button in the panel's palette. It stays an NSButton, so keyboard
/// focus, accessibility and actions behave like any other button.
final class PanelButton: NSButton {
    enum Kind { case primary, secondary, quiet }
    private let kind: Kind
    private var handler: (() -> Void)?
    private var hovering = false { didSet { needsDisplay = true } }
    init(_ title: String, kind: Kind, symbol: String? = nil, action: @escaping () -> Void) {
        self.kind = kind; handler = action
        super.init(frame: .zero)
        self.title = title; isBordered = false; target = self; self.action = #selector(invoke)
        focusRingType = .exterior
        if let symbol, let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) {
            self.image = image.withSymbolConfiguration(.init(pointSize: 14, weight: .medium)); imagePosition = .imageLeading
        }
        font = Typeface.interface(14, kind == .primary ? 600 : 500)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    @objc private func invoke() { handler?() }
    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }
    override var intrinsicContentSize: NSSize {
        let label = (title as NSString).size(withAttributes: [.font: font as Any])
        let icon: CGFloat = image == nil ? 0 : 22
        return NSSize(width: ceil(label.width + icon + (kind == .quiet ? 4 : 36)), height: kind == .quiet ? 22 : 38)
    }
    private var shape: NSBezierPath { NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 9, yRadius: 9) }
    override func draw(_ dirtyRect: NSRect) {
        let pressed = isHighlighted
        let text: NSColor
        switch kind {
        case .primary:
            (pressed || hovering ? Palette.humanPressed : Palette.human).setFill(); shape.fill()
            text = Palette.onWarm
        case .secondary:
            (pressed ? Palette.rule : hovering ? Palette.washHuman : Palette.paper).setFill(); shape.fill()
            Palette.ruleStrong.setStroke(); shape.lineWidth = 1; shape.stroke()
            text = Palette.ink
        case .quiet:
            text = hovering || pressed ? Palette.ink : Palette.machine
        }
        let alpha: CGFloat = isEnabled ? 1 : 0.45
        let attributes: [NSAttributedString.Key: Any] = [.font: font as Any, .foregroundColor: text.withAlphaComponent(alpha)]
        let label = NSAttributedString(string: title, attributes: attributes)
        let size = label.size()
        var x = (bounds.width - size.width) / 2
        if let image {
            let tinted = NSImage(size: image.size, flipped: false) { rect in
                image.draw(in: rect); text.withAlphaComponent(alpha).set(); rect.fill(using: .sourceAtop); return true
            }
            x += 11
            tinted.draw(in: NSRect(x: x - 22, y: (bounds.height - image.size.height) / 2, width: image.size.width, height: image.size.height))
        }
        label.draw(at: NSPoint(x: x, y: (bounds.height - size.height) / 2))
    }
    override func drawFocusRingMask() { shape.fill() }
    override var focusRingMaskBounds: NSRect { bounds }
}

/// Coordinates come from the broker in JPEG pixels, with a top-left origin.
/// Only the raster is loaded from disk; the app draws the target outline itself,
/// so nothing the page renders can move or fake the mark.
final class ApprovalPictureView: NSView {
    private let picture: NSImage
    private let pixels: NSSize
    private let box: ApprovalBox
    override var isFlipped: Bool { true }
    init?(_ approval: Approval) {
        guard let path = approval.imagePath, let box = approval.box,
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              data.starts(with: [0xff, 0xd8]), let bitmap = NSBitmapImageRep(data: data), let raster = bitmap.cgImage,
              raster.width > 0, raster.height > 0,
              box.x + box.width <= Double(raster.width), box.y + box.height <= Double(raster.height) else { return nil }
        pixels = NSSize(width: raster.width, height: raster.height)
        picture = NSImage(cgImage: raster, size: pixels); self.box = box
        super.init(frame: .zero)
        setAccessibilityLabel("Page capture with the action target outlined")
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: min(360, pixels.height)) }
    /// Follow the capture's aspect ratio at the available card width, up to the
    /// panel's height budget. A wide capture must not reserve an empty tall slot.
    func constrainHeight() {
        let aspect = heightAnchor.constraint(equalTo: widthAnchor, multiplier: pixels.height / pixels.width)
        aspect.priority = .defaultHigh
        NSLayoutConstraint.activate([aspect, heightAnchor.constraint(lessThanOrEqualToConstant: intrinsicContentSize.height)])
    }
    /// The target's rectangle in view coordinates, for drawing and for tests.
    func targetFrame(in bounds: NSRect) -> (image: NSRect, target: NSRect)? {
        let scale = min(bounds.width / pixels.width, bounds.height / pixels.height)
        guard scale > 0 else { return nil }
        let image = NSRect(x: (bounds.width - pixels.width * scale) / 2, y: (bounds.height - pixels.height * scale) / 2,
                           width: pixels.width * scale, height: pixels.height * scale)
        let target = NSRect(x: image.minX + box.x * scale, y: image.minY + box.y * scale,
                            width: box.width * scale, height: box.height * scale)
        return (image, target)
    }
    static let ringOffset: CGFloat = 6
    override func draw(_ dirtyRect: NSRect) {
        guard let (image, target) = targetFrame(in: bounds) else { return }
        NSGraphicsContext.saveGraphicsState()
        let frame = NSBezierPath(roundedRect: image, xRadius: 10, yRadius: 10)
        frame.addClip()
        picture.draw(in: image, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        // Quiet the page around the target so the eye lands where the click will.
        let ring = target.insetBy(dx: -Self.ringOffset, dy: -Self.ringOffset)
        let veil = NSBezierPath(rect: image)
        veil.append(NSBezierPath(roundedRect: ring, xRadius: 8, yRadius: 8)); veil.windingRule = .evenOdd
        Palette.onWarm.withAlphaComponent(0.55).setFill(); veil.fill()
        let mark = NSBezierPath(roundedRect: ring, xRadius: 8, yRadius: 8)
        Palette.onWarm.setStroke(); mark.lineWidth = 7; mark.stroke()
        Palette.human.setStroke(); mark.lineWidth = 2.5; mark.stroke()
        NSGraphicsContext.restoreGraphicsState()
        Palette.rule.setStroke(); frame.lineWidth = 1; frame.stroke()
    }
}

/// Plain words for what the broker holds. The raw reason stays available to
/// accessibility and to anyone reading the audit, never hidden.
enum ApprovalWords {
    private static func clickParts(_ detail: String) -> (name: String, destination: String?) {
        if let separator = detail.range(of: " -> ") {
            return (String(detail[..<separator.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines),
                    String(detail[separator.upperBound...]))
        }
        // Also recognize a detail whose leading whitespace has been trimmed.
        if detail.hasPrefix("-> ") { return ("", String(detail.dropFirst(3))) }
        return (detail.trimmingCharacters(in: .whitespacesAndNewlines), nil)
    }
    /// A session grant's `detail` is the text the user signs: one line per rule, then "for 3 hours",
    /// then, if the agent wrote one, its own description in quotes. The card is drawn from that text
    /// alone, so what the user reads is exactly what his signature covers.
    static func grantParts(_ detail: String) -> (rules: [String], duration: String?, label: String?) {
        var rules: [String] = []
        var duration: String?
        var label: String?
        for raw in detail.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { continue }
            if duration == nil, line.hasPrefix("for ") { duration = String(line.dropFirst(4)) } else if label == nil, line.hasPrefix("“") {
                label = line.trimmingCharacters(in: CharacterSet(charactersIn: "“”"))
            } else { rules.append(line) }
        }
        return (rules, duration, label)
    }
    /// "upload https://github.com/settings" as the card lists it: "upload on github.com/settings".
    static func rule(_ canonical: String) -> String {
        let parts = canonical.split(separator: " ", maxSplits: 1).map(String.init)
        guard parts.count == 2, let url = URL(string: parts[1]), let host = url.host else { return canonical }
        let scheme = url.scheme == "https" ? "" : "\(url.scheme ?? "")://"
        let port = url.port.map { ":\($0)" } ?? ""
        return "\(parts[0]) on \(scheme)\(host)\(port)\(url.path == "/" ? "" : url.path)"
    }
    static func title(_ approval: Approval) -> (verb: String, object: String) {
        let name = clickParts(approval.detail).name
        switch approval.kind {
        case "grant": return ("work without asking you", "for \(grantParts(approval.detail).duration ?? "a while")")
        case "signin": return ("sign in with", "“\(name)”")
        case "click": return ("click", name.isEmpty ? "an unnamed control" : "“\(name)”")
        case "press": return ("press", name.isEmpty ? "a key" : name)
        case "open": return ("open", "a new tab")
        case "goto": return ("navigate", "this tab")
        case "eval": return ("run", "a script")
        case "extension.disable": return ("disable extension", "“\(name)”")
        case "extension.uninstall": return ("remove extension", "“\(name)”")
        case "extension.install": return ("install extension", "“\(name)”")
        default: return (approval.kind, "“\(name)”")
        }
    }
    static func destination(_ approval: Approval) -> String? {
        guard approval.kind == "click", let destination = clickParts(approval.detail).destination else { return nil }
        return host(destination)
    }
    static func place(_ approval: Approval) -> String {
        if approval.kind == "grant" {
            let parts = grantParts(approval.detail)
            // The label, the agent's own words, is the card's Why line.
            return parts.rules.joined(separator: "\n")
        }
        if approval.kind.hasPrefix("extension.") { return "in Chrome" }
        if approval.canRemember, let site = approval.site { return "on \(site)" }
        if ["open", "goto"].contains(approval.kind) { return "to \(host(approval.detail))" }
        let source = "on \(host(approval.url))"
        return destination(approval).map { "\(source), which leads to \($0)" } ?? source
    }
    /// GRANT-ORIGIN: a whole site as it is covered: host and port exactly (www. kept), with http:// when it is not https.
    static func site(_ origin: String) -> String {
        guard let url = URL(string: origin), let host = url.host else { return origin }
        let port = url.port.map { ":\($0)" } ?? ""
        return (url.scheme == "https" ? "" : "\(url.scheme ?? "http")://") + host + port
    }
    static func host(_ text: String) -> String {
        guard let url = URL(string: text), let host = url.host else { return text }
        let port = url.port.map { ":\($0)" } ?? ""
        let path = url.path.count > 1 ? url.path : ""
        return host.replacingOccurrences(of: "www.", with: "") + port + path
    }
    static func reason(_ reason: String) -> String {
        func after(_ prefix: String) -> String? { reason.hasPrefix(prefix) ? String(reason.dropFirst(prefix.count)) : nil }
        // The one thing every session grant card says, whatever was asked for.
        if reason == "session grant" { return "Payments, purchases, sending messages, sign-in and security changes still ask you every time." }
        if let word = after("verb:") { return "Held because its name contains “\(word)”." }
        if let word = after("enter-submits:") { return "Held because Enter would activate a button or link with “\(word)” in its name." }
        if after("url-pattern:") != nil { return "Held because this address is on the protected list." }
        // EVAL-READONLY: daemon/policy.ts EVAL_WRITE_HOLD. The script is on the card, exactly as it would run.
        if reason == "page script that can change the page" { return "Held because a script can click, submit, send and navigate on this page, and Gaddi cannot check what it will do. Approve only a script you have read." }
        if let key = after("key:") { return "Held because \(key.components(separatedBy: " on ").first ?? key) is guarded on this site." }
        return "Held because this action needs your approval."
    }
}

/// One held action: what the agent wants, where, what it looks like, and the decision.
final class ApprovalCard: NSStackView {
    /// `remote` is true while the user's other device may also answer this request; the card then says so.
    /// `zone`, when given, makes the request's sites test zones (and answers it) with one Touch ID.
    init(_ approval: Approval, enabled: Bool, remote: Bool = false, zone: (() -> Void)? = nil, decide: @escaping (String) -> Void) {
        super.init(frame: .zero)
        orientation = .vertical; alignment = .leading; spacing = 0
        let words = ApprovalWords.title(approval)
        let headingFont = Typeface.heading(22)
        // Who first (the harness and its chat), then the decision itself as the heading.
        let who = NSTextField(wrappingLabelWithString: approval.who)
        who.font = Typeface.interface(13, 600); who.textColor = Palette.machine; who.isSelectable = true
        who.lineBreakMode = .byWordWrapping; who.maximumNumberOfLines = 2
        who.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let verb = words.verb.prefix(1).uppercased() + words.verb.dropFirst()
        let title = NSMutableAttributedString(string: "\(verb) \(words.object)", attributes: [
            .font: headingFont, .foregroundColor: Palette.ink])
        let paragraph = NSMutableParagraphStyle()
        // AppKit rounds a fractional multiline height down, which can leave its
        // final line unpainted. Keep the existing leading on a whole-point grid.
        paragraph.minimumLineHeight = ceil((headingFont.ascender - headingFont.descender + headingFont.leading) * 1.08)
        paragraph.maximumLineHeight = paragraph.minimumLineHeight
        title.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: title.length))
        let heading = NSTextField(wrappingLabelWithString: ""); heading.attributedStringValue = title
        heading.lineBreakMode = .byWordWrapping; heading.maximumNumberOfLines = 0; heading.isSelectable = true
        heading.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let place = NSAttributedString(string: ApprovalWords.place(approval), attributes: [
            .font: Typeface.interface(13), .foregroundColor: Palette.inkSoft])
        let where_ = NSTextField(wrappingLabelWithString: ""); where_.attributedStringValue = place
        where_.lineBreakMode = .byWordWrapping; where_.maximumNumberOfLines = 0; where_.isSelectable = true
        where_.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        // For a session grant this is the time to answer, not how long the grant would last.
        let count = approval.kind == "grant" ? ApprovalWords.grantParts(approval.detail).rules.count : 0
        let countText = count > 20 ? "\(count) rules, " : ""
        // The time to answer, never how long the approval would last: that is the "If you approve" line.
        let until = NSTextField(labelWithString: approval.expiresAt.map { "\(countText)decide by \(displayTime($0))" } ?? "")
        until.font = Typeface.figures(12); until.textColor = Palette.inkSoft
        until.setContentHuggingPriority(.required, for: .horizontal)
        let meta = NSStackView(views: [where_, until]); meta.distribution = .fill; meta.spacing = 16; meta.alignment = .top
        // KIND-CARD: paying, sending and account security carry the broker's one line of what is at stake; others carry none.
        let stake = approval.atStake.map { text -> NSTextField in
            let line = NSTextField(wrappingLabelWithString: text)
            line.font = Typeface.interface(13, 600); line.textColor = Palette.ink; line.isSelectable = true
            line.lineBreakMode = .byWordWrapping; line.maximumNumberOfLines = 0
            line.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            return line
        }

        // Labelled facts: the project, the agent's own purpose (its words, not checked), and what approving gives.
        func fact(_ label: String, _ value: String, quiet: Bool = false) -> NSTextField {
            let text = NSMutableAttributedString(string: label + "  ", attributes: [
                .font: Typeface.interface(13, 600), .foregroundColor: Palette.inkSoft])
            text.append(NSAttributedString(string: value, attributes: [
                .font: Typeface.interface(13), .foregroundColor: quiet ? Palette.inkSoft : Palette.ink]))
            let field = NSTextField(wrappingLabelWithString: ""); field.attributedStringValue = text
            field.lineBreakMode = .byWordWrapping; field.maximumNumberOfLines = 0; field.isSelectable = true
            field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            return field
        }
        var facts: [NSTextField] = []
        if let project = approval.project { facts.append(fact("Project", project)) }
        facts.append(approval.why.map { fact("Why", "“\($0)” (the agent’s words)") } ?? fact("Why", "the agent gave no reason", quiet: true))
        if approval.kind == "eval" { facts.append(fact("Script", approval.detail)) }
        if let allows = approval.allows { facts.append(fact("If you approve", allows)) }
        // GRANT-ORIGIN: a choice that lasts (a session grant, Always allow, a test zone) says the exact site it covers,
        // and the broker's line naming a sibling it leaves out, so a later request there is no surprise.
        let lasting = approval.kind == "grant" || approval.canRemember || zone != nil && !approval.zoneSites.isEmpty
        if lasting && !approval.covers.isEmpty {
            facts.append(fact("Covers", approval.covers.joined(separator: ", ")))
            if let hint = approval.originHint {
                let line = NSTextField(wrappingLabelWithString: hint)
                line.font = Typeface.interface(13); line.textColor = Palette.inkSoft; line.isSelectable = true
                line.lineBreakMode = .byWordWrapping; line.maximumNumberOfLines = 0
                line.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
                facts.append(line)
            }
        }
        let because = NSTextField(wrappingLabelWithString: ApprovalWords.reason(approval.reason))
        because.font = Typeface.interface(13); because.textColor = Palette.inkSoft
        because.setAccessibilityHelp(approval.reason)
        let phone = NSTextField(wrappingLabelWithString: "Can also be approved from your phone.")
        phone.font = Typeface.interface(13); phone.textColor = Palette.machine

        let deny = PanelButton("Deny", kind: .secondary) { decide("deny") }
        // KIND-CARD: the broker says whether this card may offer "Always allow <kind> on <site>"; the app only shows it.
        let always = approval.alwaysAllow
        let approve = PanelButton(approval.canRemember || always != nil ? "Allow once" : "Approve with Touch ID", kind: .primary, symbol: "touchid") { decide("grant") }
        deny.isEnabled = enabled; approve.isEnabled = enabled
        let spacer = NSView(); spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let actions = NSStackView(views: [spacer, deny, approve]); actions.spacing = 10

        addArrangedSubview(who); setCustomSpacing(4, after: who)
        addArrangedSubview(heading); setCustomSpacing(6, after: heading)
        addArrangedSubview(meta); setCustomSpacing(12, after: meta)
        if let stake { addArrangedSubview(stake); setCustomSpacing(12, after: stake) }
        for field in facts { addArrangedSubview(field); setCustomSpacing(4, after: field) }
        if let last = facts.last { setCustomSpacing(18, after: last) }
        if let picture = ApprovalPictureView(approval) {
            addArrangedSubview(picture); setCustomSpacing(12, after: picture)
            picture.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
            picture.constrainHeight()
        }
        addArrangedSubview(because); setCustomSpacing(remote ? 6 : 22, after: because)
        if remote { addArrangedSubview(phone); setCustomSpacing(22, after: phone) }
        addArrangedSubview(actions)
        if approval.canRemember {
            // The image-bearing NSButton extends one point below its alignment rectangle.
            edgeInsets = NSEdgeInsets(top: 0, left: 0, bottom: 1, right: 0)
            let remember = PanelButton(approval.kind == "upload" ? "Always allow uploads on this site" : "Always allow on this site", kind: .secondary, symbol: "touchid") { decide("remember") }
            remember.isEnabled = enabled && approval.site != nil
            let row = NSStackView(views: [NSView(), remember]); row.spacing = 10
            setCustomSpacing(10, after: actions); addArrangedSubview(row)
            row.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
        if let always {
            // The image-bearing NSButton extends one point below its alignment rectangle.
            edgeInsets = NSEdgeInsets(top: 0, left: 0, bottom: 1, right: 0)
            // The lasting choice is drawn quieter than "Allow once": the filled button is the one-off, so a habitual
            // press never lands on the choice that stops Gaddi asking.
            let button = PanelButton(KindWords.alwaysAllow(always), kind: .secondary, symbol: "touchid") { decide("remember") }
            button.toolTip = "Agents may do this on \(always.site) without asking from now on. You can remove it in What agents may do without asking."
            button.isEnabled = enabled
            let row = NSStackView(views: [NSView(), button]); row.spacing = 10
            setCustomSpacing(10, after: actions); addArrangedSubview(row)
            row.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
        if let zone, !approval.zoneSites.isEmpty {
            // The exact site, never shortened: a zone on www.example.com is not one on example.com.
            let sites = approval.zoneSites.map(ApprovalWords.site)
            let named = sites.count == 1 ? sites[0] : "these \(sites.count) sites"
            let button = PanelButton("Test zone: always allow on \(named)", kind: .quiet, symbol: "checkmark.shield") { zone() }
            button.isEnabled = enabled
            button.toolTip = "Sign-in, uploads, posts, deletes and account or security changes on \(sites.joined(separator: ", ")) run without asking, for every agent, until you remove it. Payments and sending messages still ask."
            let row = NSStackView(views: [NSView(), button]); row.spacing = 10
            setCustomSpacing(10, after: arrangedSubviews.last!); addArrangedSubview(row)
            row.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
        for view in [who, heading, meta, because, actions] + facts + [stake].compactMap({ $0 }) { view.widthAnchor.constraint(equalTo: widthAnchor).isActive = true }
        if remote { phone.widthAnchor.constraint(equalTo: widthAnchor).isActive = true }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}

final class RememberedPermissionList<Item>: NSStackView {
    init(_ items: [Item], title: String, explanation: String, enabled: Bool, action: String = "Revoke", label: (Item) -> String, revoke: @escaping (Item) -> Void) {
        super.init(frame: .zero)
        orientation = .vertical; alignment = .leading; spacing = 12
        let heading = NSTextField(labelWithString: title)
        heading.font = Typeface.heading(18); heading.textColor = Palette.ink
        addArrangedSubview(heading)
        let explanation = NSTextField(wrappingLabelWithString: explanation)
        explanation.font = Typeface.interface(13); explanation.textColor = Palette.inkSoft
        addArrangedSubview(explanation)
        explanation.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        for item in items {
            let label = NSTextField(wrappingLabelWithString: label(item))
            label.font = Typeface.interface(13); label.textColor = Palette.ink; label.isSelectable = true
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            let button = PanelButton(action, kind: .secondary) { revoke(item) }
            button.isEnabled = enabled
            let row = NSStackView(views: [label, button]); row.spacing = 12; row.alignment = .centerY
            addArrangedSubview(row); row.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}
typealias RememberedSigninList = RememberedPermissionList<String>
typealias RememberedSendList = RememberedPermissionList<SendPermission>
typealias RememberedUploadList = RememberedPermissionList<String>
typealias SessionGrantList = RememberedPermissionList<SessionGrant>
extension RememberedPermissionList where Item == String {
    convenience init(uploads sites: [String], enabled: Bool, revoke: @escaping (String) -> Void) {
        self.init(sites, title: "Remembered uploads", explanation: sites.isEmpty
            ? "No uploads are remembered. Uploads wait for your approval."
            : "Uploads on these exact sites run without asking. Protected pages and files keep their checks. Revoke to require approval again.",
            enabled: enabled, label: { $0 }, revoke: revoke)
    }
    convenience init(_ sites: [String], enabled: Bool, revoke: @escaping (String) -> Void) {
        self.init(sites, title: "Remembered sign-ins", explanation: sites.isEmpty
            ? "No sites are remembered. Sign-ins wait for your approval."
            : "Sign-ins on these exact sites run without asking. Revoke to require approval again.", enabled: enabled, label: { $0 }, revoke: revoke)
    }
}
extension RememberedPermissionList where Item == SendPermission {
    convenience init(_ rules: [SendPermission], enabled: Bool, revoke: @escaping (SendPermission) -> Void) {
        self.init(rules, title: "Remembered sends", explanation: rules.isEmpty
            ? "No sends are remembered. Sending waits for your approval."
            : "Only these send actions on these exact sites run without asking. Revoke to require approval again.", enabled: enabled,
            label: { "\($0.site)\n\($0.label) (\($0.reason.components(separatedBy: ":").last ?? "send"))" }, revoke: revoke)
    }
}

extension SessionGrant {
    /// What the panel shows for one active grant: who, until when, what is waived, and the agent's own words.
    var summary: String {
        var lines = ["\(caller) · until \(displayTime(expiresAt))"] + rules.map(ApprovalWords.rule)
        if let label { lines.append("Described by the agent as: “\(label)”") }
        if approver == "remote" { lines.append("Approved from your phone") }
        return lines.joined(separator: "\n")
    }
}
extension RememberedPermissionList where Item == SessionGrant {
    /// Always shown, even when empty, so the user can see that nothing is running unattended.
    /// Ending a grant only removes authority, which is why this list asks for no Touch ID.
    convenience init(_ grants: [SessionGrant], enabled: Bool, end: @escaping (SessionGrant) -> Void) {
        self.init(grants, title: "Session grants", explanation: grants.isEmpty
            ? "No session grants. An agent can ask for one at the start of a chat."
            : "Each chat below can do its listed actions without asking, until the time shown. End one to make it ask again.",
            enabled: enabled, action: "End now", label: { $0.summary }, revoke: end)
    }
}

extension RemoteDecision {
    /// One line of "answered from your phone": "Approved from phone: codex click “Post” on example.com, 14:02".
    var line: String {
        let words = ApprovalWords.title(approval)
        // A session grant's place is a list of rules, which does not belong in one line.
        let place = approval.kind == "grant" ? "" : " " + ApprovalWords.place(approval)
        return "\(approved ? "Approved" : "Denied") from phone: \(approval.caller) \(words.verb) \(words.object)\(place), \(displayTime(at))"
    }
}

/// "Approvals from your phone": what the switch allows, what it never allows, the one honest limit, and the switch
/// itself. Turning it on needs Touch ID; turning it off only removes authority, so it needs none.
final class RemotePanel: NSStackView {
    static let title = "Approvals from your phone"
    init(_ status: RemoteStatus, decisions: [RemoteDecision], canTurnOn: Bool, canTurnOff: Bool,
         turnOn: @escaping () -> Void, turnOff: @escaping () -> Void) {
        super.init(frame: .zero)
        orientation = .vertical; alignment = .leading; spacing = 12
        let heading = NSTextField(labelWithString: RemotePanel.title)
        heading.font = Typeface.heading(18); heading.textColor = Palette.ink
        addArrangedSubview(heading)
        if status.enabled {
            let since = status.enabledAt.map { ", since \(displayDayAndTime($0))" } ?? ""
            let key = status.fingerprint.map(shortFingerprint) ?? "unknown"
            addLine("On\(since). It answers to the key \(key). Requests it can answer say so on their card.", color: Palette.ink)
            let off = PanelButton("Turn off", kind: .secondary) { turnOff() }
            off.isEnabled = canTurnOff
            addArrangedSubview(off)
        } else {
            addLine("Off. Turn it on to approve uploads, posts and deletes on the pages an agent names, and session grants of up to 2 hours, from your phone.")
            addLine("Payments, purchases, sign-in, security pages and sending messages always need Touch ID on this Mac.")
            addLine("The limit: a program running as you on this Mac that can read the phone approver's key could approve these requests too.")
            addLine(status.candidate.map { "A key from your phone approver is waiting: \(shortFingerprint($0)). Check that your phone approver shows the same digits." }
                ?? "No key from a phone approver has been found yet.", color: Palette.ink)
            let on = PanelButton("Turn on…", kind: .primary, symbol: "touchid") { turnOn() }
            on.isEnabled = canTurnOn && status.candidate != nil
            addArrangedSubview(on)
        }
        if !decisions.isEmpty {
            addLine("Answered from your phone", color: Palette.ink)
            for decision in decisions { addLine(decision.line) }
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    private func addLine(_ text: String, color: NSColor = Palette.inkSoft) {
        let field = NSTextField(wrappingLabelWithString: text)
        field.font = Typeface.interface(13); field.textColor = color; field.isSelectable = true
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        addArrangedSubview(field)
        field.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
    }
}

/// The same pending-action body serves the live panel and the offscreen harness.
final class ApprovalList: NSStackView {
    /// `remote` holds the ids of the waiting requests the user's other device may also answer.
    init(_ approvals: [Approval], enabled: Bool, remote: Set<String> = [], zone: ((Approval) -> Void)? = nil,
         decide: @escaping (Approval, String) -> Void) {
        super.init(frame: .zero)
        orientation = .vertical; alignment = .leading; spacing = 28
        func add(_ view: NSView) {
            addArrangedSubview(view)
            view.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
        if approvals.isEmpty {
            let empty = NSTextField(wrappingLabelWithString: "Nothing is waiting for you. Actions that need your approval appear here.")
            empty.font = Typeface.interface(14); empty.textColor = Palette.inkSoft; add(empty)
        }
        for (index, approval) in approvals.enumerated() {
            if index > 0 { add(PanelRule()) }
            add(ApprovalCard(approval, enabled: enabled && !approval.expired, remote: remote.contains(approval.id),
                             zone: zone.map { act in { act(approval) } }) { decide(approval, $0) })
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}

/// TEST-ZONE: the user's standing test ground. Always shown, even empty. Adding needs Touch ID; removing only
/// takes authority away, so it asks for none.
final class ZoneList: NSStackView {
    private let field = NSTextField()
    init(_ sites: [String], sandbox: [String] = [], canAdd: Bool, canRemove: Bool, add: @escaping (String) -> Void, remove: @escaping (String) -> Void,
         sandboxOn: @escaping (String) -> Void = { _ in }, sandboxOff: @escaping (String) -> Void = { _ in }) {
        super.init(frame: .zero)
        orientation = .vertical; alignment = .leading; spacing = 12
        let heading = NSTextField(labelWithString: "Test zones")
        heading.font = Typeface.heading(18); heading.textColor = Palette.ink
        addArrangedSubview(heading)
        let explanation = NSTextField(wrappingLabelWithString: sites.isEmpty
            ? "No test zones. Make a site you only use for testing a test zone and agents can sign in, upload, post, delete and change account or security settings there without asking. Payments and sending messages still ask every time."
            : "Agents sign in, upload, post, delete and change account or security settings on these sites without asking, until you remove them. Payments and sending messages still ask every time. A zone covers whichever account is signed in on that site, so use it only for test accounts.")
        explanation.font = Typeface.interface(13); explanation.textColor = Palette.inkSoft
        addArrangedSubview(explanation)
        explanation.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        for site in sites {
            let label = NSTextField(labelWithString: site)
            label.font = Typeface.interface(13); label.textColor = Palette.ink; label.isSelectable = true
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            let button = PanelButton("Remove", kind: .secondary) { remove(site) }
            button.isEnabled = canRemove
            // SANDBOX: a zone can be made a sandbox (Touch ID) and turned back into a plain zone (no Touch ID).
            let boxed = sandbox.contains(site)
            var views: [NSView] = [label]
            if boxed {
                let tag = NSTextField(labelWithString: "SANDBOX")
                tag.font = Typeface.interface(11); tag.textColor = .white
                tag.drawsBackground = true; tag.backgroundColor = NSColor(calibratedRed: 0.78, green: 0.16, blue: 0.16, alpha: 1)
                tag.toolTip = "Payments, purchases and sends run here without asking too"
                views.append(tag)
                let off = PanelButton("End sandbox", kind: .secondary) { sandboxOff(site) }
                off.isEnabled = canRemove
                views.append(off)
            } else {
                let on = PanelButton("Make sandbox", kind: .quiet, symbol: "touchid") { sandboxOn(site) }
                on.isEnabled = canAdd
                on.toolTip = "Also let agents pay, buy and send messages here without asking"
                views.append(on)
            }
            views.append(button)
            let row = NSStackView(views: views); row.spacing = 12; row.alignment = .centerY
            addArrangedSubview(row); row.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
        if !sandbox.isEmpty {
            let warning = NSTextField(wrappingLabelWithString: "On a sandbox, agents also pay, buy, order, transfer and send messages without asking, and Stripe test checkouts run too. Every page of a sandbox shows a red band. Use it only for sites that hold test data and test payment keys.")
            warning.font = Typeface.interface(13); warning.textColor = NSColor(calibratedRed: 0.70, green: 0.12, blue: 0.12, alpha: 1)
            addArrangedSubview(warning)
            warning.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
        field.placeholderString = "https://staging.example.com"
        field.font = Typeface.interface(13)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let button = PanelButton("Add test zone", kind: .secondary, symbol: "touchid") { [weak self] in
            guard let self else { return }
            let text = self.field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let site = zoneOrigin(text.contains("://") ? text : "https://" + text) else { return }
            add(site)
        }
        field.isEnabled = canAdd; button.isEnabled = canAdd
        let row = NSStackView(views: [field, button]); row.spacing = 12; row.alignment = .centerY
        addArrangedSubview(row); row.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}

/// Everything waiting, grouped by the agent that asked, biggest group first. A group of two or more can be
/// approved or denied as a whole with one Touch ID.
final class ReviewList: NSStackView {
    init(_ approvals: [Approval], enabled: Bool, remote: Set<String> = [],
         decide: @escaping (Approval, String) -> Void, decideAll: @escaping ([Approval], String) -> Void,
         zone: @escaping (Approval) -> Void) {
        super.init(frame: .zero)
        orientation = .vertical; alignment = .leading; spacing = 28
        func add(_ view: NSView) {
            addArrangedSubview(view)
            view.widthAnchor.constraint(equalTo: widthAnchor).isActive = true
        }
        if approvals.isEmpty {
            let empty = NSTextField(wrappingLabelWithString: "Nothing is waiting for you. Actions that need your approval appear here.")
            empty.font = Typeface.interface(14); empty.textColor = Palette.inkSoft; add(empty)
        }
        // One group per chat (harness and chat title), so two chats of the same harness are never mixed.
        let groups = Dictionary(grouping: approvals, by: \.who).sorted { ($1.value.count, $0.key) < ($0.value.count, $1.key) }
        for (index, group) in groups.enumerated() {
            if index > 0 { add(PanelRule()) }
            let live = group.value.filter { !$0.expired }
            // Only the tier a grant could cover is approved in bulk; a payment, send or sign-in is always its own decision.
            let bulk = live.filter { $0.kind == "grant" || !$0.zoneSites.isEmpty }
            if groups.count > 1 || live.count > 1 {
                let title = NSTextField(labelWithString: "\(group.key) · \(group.value.count) waiting")
                title.font = Typeface.heading(16); title.textColor = Palette.machine
                title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
                var views: [NSView] = [title, NSView()]
                if live.count > 1 {
                    let deny = PanelButton("Deny all", kind: .secondary) { decideAll(live, "deny") }
                    deny.isEnabled = enabled; views.append(deny)
                }
                if bulk.count > 1 {
                    let approve = PanelButton(bulk.count == live.count ? "Approve all \(bulk.count)" : "Approve \(bulk.count) posts, deletes and uploads",
                                              kind: .primary, symbol: "touchid") { decideAll(bulk, "grant") }
                    approve.isEnabled = enabled; views.append(approve)
                }
                let header = NSStackView(views: views); header.spacing = 10; header.alignment = .centerY
                add(header)
            }
            add(ApprovalList(group.value, enabled: enabled, remote: remote, zone: zone, decide: decide))
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}

/// KIND-SETTINGS: plain words for the switches, for a reader who is not a programmer.
enum KindWords {
    /// The row's name.
    static func name(_ kind: String) -> String {
        switch kind {
        case "script": return "Page scripts"
        case "checkout": return "Cart and checkout"
        case "upload": return "File uploads"
        case "delete": return "Deleting"
        case "post": return "Posting and sharing"
        case "signin": return "Signing in"
        default: return kind.prefix(1).uppercased() + kind.dropFirst()
        }
    }
    /// What "Always allow … on <site>" and the menu name it as.
    static func short(_ kind: String) -> String {
        switch kind {
        case "script": return "scripts"
        case "checkout": return "cart and checkout"
        case "upload": return "uploads"
        case "delete": return "deleting"
        case "post": return "posting"
        case "signin": return "sign-in"
        default: return kind
        }
    }
    /// One line: what it covers, and what can go wrong. The scripts line carries the honest limit of the script guard.
    static func line(_ kind: String) -> String {
        switch kind {
        case "script": return "Small programs an agent runs on a page to click or fill things in. An allowed script is stopped from pressing the buttons Gaddi would ask you about, but one written to hide what it does can get around that; payment and account pages still ask."
        case "checkout": return "Opening a cart, changing or removing what is in it, and going to the checkout. Paying still asks; an agent could fill a cart you did not want."
        case "upload": return "Sending a file from this Mac to a site. The wrong file could end up there; keys and other protected files are always refused."
        case "delete": return "Deleting or removing things on a site. What is deleted may not come back."
        case "post": return "Posting, publishing or sharing on a site. Other people may see it before you do."
        case "signin": return "Signing in with a login saved in 1Password. The agent then acts as you on that site."
        default: return "Asks you unless you allow it."
        }
    }
    static func asked(_ count: Int) -> String {
        count == 0 ? "Not asked in the last 7 days" : count == 1 ? "Asked once in the last 7 days" : "Asked \(count) times in the last 7 days"
    }
    private static func list(_ items: [String]) -> String {
        items.count <= 1 ? items.joined() : items.dropLast().joined(separator: ", ") + " and " + items.last!
    }
    /// The fixed group, as one sentence built from the kinds the broker says always ask.
    static func alwaysAsks(_ kinds: [String]) -> String {
        let words: [String: String] = ["money": "Paying", "send": "sending messages", "account": "account and security changes",
                                       "extension": "Chrome extensions", "custom": "anything you protected yourself"]
        let named = ["money", "send", "account", "extension", "custom"].filter(kinds.contains).compactMap { words[$0] }
        guard !named.isEmpty else { return "Everything below asks you until you allow it." }
        let sentence = list(named)
        return sentence.prefix(1).uppercased() + sentence.dropFirst() + " always ask you."
    }
    /// The card's lasting choice, with the exact site; a site too long for one button says "this site" (its tooltip names it).
    static func alwaysAllow(_ always: AlwaysKind) -> String {
        let site = ApprovalWords.site(always.site)
        return site.count <= 32 ? "Always allow \(short(always.kind)) on \(site)" : "Always allow \(short(always.kind)) on this site"
    }
    /// The menu's summary when anything runs without asking everywhere.
    static func menu(_ kinds: [String]) -> String { "Allowed without asking: " + kinds.map(short).joined(separator: ", ") }
    /// What a Touch ID sheet names when Save lets agents do more.
    static func loosened(_ draft: KindsDraft) -> String {
        let before = Dictionary(uniqueKeysWithValues: draft.base.switches.map { ($0.kind, $0) })
        let more = draft.switches.filter { $0.mode == "allow" && before[$0.kind]?.mode != "allow" }.map { short($0.kind) }
        return more.isEmpty ? "Save what agents may do without asking" : "Let agents do these without asking: \(more.joined(separator: ", "))"
    }
}

/// KIND-SETTINGS: "What agents may do without asking". Two groups: what always asks (one sentence, no controls) and
/// the user's six switches, each Ask or Allow with its allowed sites. Edits wait for one Save; Save needs Touch ID only
/// when the broker says the change lets agents do more (kinds.preview). Removing a remembered upload or sign-in site
/// uses that list's own revoke at once, as the lists further down do.
final class KindsPane: NSStackView {
    static let title = "What agents may do without asking"
    /// `loosens` is the broker's answer for the edits shown, nil while it is not known yet.
    init(_ draft: KindsDraft, loosens: Bool?, expanded: Set<String>, error: String?, canSave: Bool, canSign: Bool, canRemove: Bool,
         setMode: @escaping (String, String) -> Void, toggle: @escaping (String) -> Void,
         remove: @escaping (KindSwitch, String) -> Void, reset: @escaping () -> Void, save: @escaping () -> Void) {
        super.init(frame: .zero)
        orientation = .vertical; alignment = .leading; spacing = 12
        func full(_ view: NSView) { addArrangedSubview(view); view.widthAnchor.constraint(equalTo: widthAnchor).isActive = true }
        func text(_ value: String, size: CGFloat = 13, weight: CGFloat = 400, color: NSColor = Palette.inkSoft) -> NSTextField {
            let field = NSTextField(wrappingLabelWithString: value)
            field.font = Typeface.interface(size, weight); field.textColor = color; field.isSelectable = true
            field.lineBreakMode = .byWordWrapping; field.maximumNumberOfLines = 0
            field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            return field
        }
        let heading = NSTextField(labelWithString: KindsPane.title)
        heading.font = Typeface.heading(18); heading.textColor = Palette.ink
        addArrangedSubview(heading)
        full(text("Allowing more needs Touch ID when you save. Making agents ask again never does."))
        setCustomSpacing(18, after: arrangedSubviews.last!)
        full(text("Always asks you", weight: 600, color: Palette.ink)); setCustomSpacing(4, after: arrangedSubviews.last!)
        full(text(KindWords.alwaysAsks(draft.base.alwaysAsks)))
        setCustomSpacing(18, after: arrangedSubviews.last!)
        full(text("Your choice", weight: 600, color: Palette.ink))
        let before = Dictionary(uniqueKeysWithValues: draft.base.switches.map { ($0.kind, $0) })
        for entry in draft.switches {
            let row = NSStackView(); row.orientation = .vertical; row.alignment = .leading; row.spacing = 4
            func line(_ view: NSView) { row.addArrangedSubview(view); view.widthAnchor.constraint(equalTo: row.widthAnchor).isActive = true }
            // The name, and under it how often this asked lately: what the user decides with.
            let unsaved = before[entry.kind].map { $0.mode != entry.mode || $0.sites != entry.sites } ?? false
            let name = text(KindWords.name(entry.kind), weight: 600, color: Palette.ink)
            let count = text(KindWords.asked(entry.asked7d) + (unsaved ? " · changed, not saved yet" : ""))
            let label = NSStackView(views: [name, count]); label.orientation = .vertical; label.alignment = .leading; label.spacing = 2
            var choices: [NSView] = [label]
            // One width for both, the widest with its check mark, so the two columns line up from row to row.
            let modeWidth = PanelButton("Allow", kind: .secondary, symbol: "checkmark") {}.intrinsicContentSize.width
            for (mode, title) in [("ask", "Ask"), ("allow", "Allow")] {
                let chosen = entry.mode == mode
                // The chosen mode carries a check mark; both stay ordinary panel buttons.
                let button = PanelButton(title, kind: .secondary, symbol: chosen ? "checkmark" : nil) { setMode(entry.kind, mode) }
                button.setAccessibilityLabel("\(KindWords.name(entry.kind)): \(title)\(chosen ? ", chosen" : "")")
                button.isEnabled = canSave
                button.widthAnchor.constraint(equalToConstant: modeWidth).isActive = true
                choices.append(button)
            }
            let top = NSStackView(views: choices); top.spacing = 8; top.alignment = .centerY
            top.setCustomSpacing(8, after: label)
            line(top)
            // The words take what the two buttons leave, so a long count wraps under the name instead of vanishing.
            label.widthAnchor.constraint(equalTo: top.widthAnchor, constant: -(2 * modeWidth + 16)).isActive = true
            for field in [name, count] { field.widthAnchor.constraint(equalTo: label.widthAnchor).isActive = true }
            row.setCustomSpacing(8, after: top)
            line(text(KindWords.line(entry.kind)))
            if !entry.sites.isEmpty {
                let open = expanded.contains(entry.kind)
                let sites = entry.sites.count == 1 ? "1 site" : "\(entry.sites.count) sites"
                let disclosure = PanelButton("Allowed on \(sites)", kind: .quiet, symbol: open ? "chevron.down" : "chevron.right") { toggle(entry.kind) }
                disclosure.setAccessibilityLabel("\(KindWords.name(entry.kind)): allowed on \(sites), \(open ? "shown" : "hidden")")
                row.addArrangedSubview(disclosure)
                if open {
                    if !entry.listed { line(text("These are your remembered \(entry.kind == "upload" ? "upload" : "sign-in") sites. Remove asks for Touch ID and applies at once.")) }
                    for site in entry.sites {
                        let label = text(site, color: Palette.ink)
                        let button = PanelButton("Remove", kind: .secondary) { remove(entry, site) }
                        // A remembered upload or sign-in site is removed with its list's signed revoke, so it needs the key.
                        button.isEnabled = canRemove && (entry.listed || canSign)
                        let siteRow = NSStackView(views: [label, button]); siteRow.spacing = 12; siteRow.alignment = .centerY
                        line(siteRow)
                    }
                }
            }
            full(row)
            setCustomSpacing(18, after: row)
        }
        if let error {
            let note = PanelNote("Not saved: \(error)")
            full(note)
        } else if draft.changed {
            full(text(loosens == nil ? "Checking what saving needs…"
                : loosens! ? "Saving lets agents do more without asking, so it needs Touch ID."
                : "Saving only makes agents ask more, so it needs no Touch ID.", color: Palette.ink))
        }
        let resetButton = PanelButton("Reset to defaults", kind: .quiet) { reset() }
        resetButton.toolTip = "Every switch back to Ask, and their sites removed. Remembered upload and sign-in sites stay until you remove them."
        resetButton.isEnabled = canSave && !draft.isDefault
        let signed = draft.changed && loosens == true
        let saveButton = PanelButton(signed ? "Save with Touch ID" : "Save", kind: .primary, symbol: signed ? "touchid" : nil) { save() }
        saveButton.isEnabled = canSave && draft.changed && loosens != nil && (!signed || canSign)
        let actions = NSStackView(views: [resetButton, NSView(), saveButton]); actions.spacing = 10; actions.alignment = .centerY
        full(actions)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}

/// The menu-bar mark: the browser window an agent works in, with the agent's dot
/// inside it. Drawn as a template so macOS tints it for the menu bar it lands in.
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

/// A calm line of state (disconnected, key missing, an error) above the approvals.
final class PanelNote: NSTextField {
    init(_ text: String) {
        super.init(frame: .zero)
        stringValue = text; isEditable = false; isSelectable = true; isBordered = false
        drawsBackground = true; backgroundColor = Palette.washHuman
        font = Typeface.interface(13); textColor = Palette.ink
        lineBreakMode = .byWordWrapping; cell?.wraps = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}

/// The ruled separator between two held actions.
final class PanelRule: NSBox {
    init() {
        super.init(frame: .zero)
        boxType = .custom; borderWidth = 0; fillColor = Palette.rule
        heightAnchor.constraint(equalToConstant: 1).isActive = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}
