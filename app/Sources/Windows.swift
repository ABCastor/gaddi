// The two surfaces' AppKit shells, and the main menu Gaddi shows while its window is open.
//
// COMMAND-W: Command-W closes the window and the menu bar panel. An accessory app has no main menu, which is why
// Command-W did nothing in the old app; both surfaces now answer it themselves (performKeyEquivalent), and the main
// menu installed for the window carries File > Close as well. Escape also closes the panel.
import AppKit
import SwiftUI

enum KeyCommand {
    /// Command-W, with no other modifier.
    static func isClose(_ event: NSEvent) -> Bool {
        event.type == .keyDown && event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command
            && event.charactersIgnoringModifiers?.lowercased() == "w"
    }
}

/// The window: a real, resizable window that remembers its size. It stays a non-activating panel so a request that
/// arrives can show it without taking the user's focus (PendingApprovalVisibility, ReviewWindowFloat).
final class GaddiWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if KeyCommand.isClose(event) { performClose(nil); return true }
        return super.performKeyEquivalent(with: event)
    }
}

/// The menu bar panel: Crossfeed's menu, as a borderless panel under the status item so SwiftUI's own buttons, fields
/// and drags work in it. It takes the keyboard without activating Gaddi, and closes on Escape, Command-W, or a click
/// anywhere else.
final class MenuPanel: NSPanel {
    var onClose: () -> Void = {}
    /// True while a Touch ID sheet or an alert the panel asked for is up: losing the keyboard to it is not a click elsewhere.
    var keepOpen: () -> Bool = { false }
    init(content: NSView) {
        super.init(contentRect: NSRect(x: 0, y: 0, width: Metrics.panelWidth, height: 400),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        isFloatingPanel = true
        level = .popUpMenu
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        hasShadow = true
        backgroundColor = .clear
        isOpaque = false
        collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary, .moveToActiveSpace]
        let frame = NSView()
        frame.wantsLayer = true
        frame.layer?.cornerRadius = 12
        frame.layer?.cornerCurve = .continuous
        frame.layer?.masksToBounds = true
        frame.layer?.borderWidth = 0.5
        frame.layer?.borderColor = NSColor.black.withAlphaComponent(0.12).cgColor
        content.translatesAutoresizingMaskIntoConstraints = false
        frame.addSubview(content)
        NSLayoutConstraint.activate([
            content.leadingAnchor.constraint(equalTo: frame.leadingAnchor), content.trailingAnchor.constraint(equalTo: frame.trailingAnchor),
            content.topAnchor.constraint(equalTo: frame.topAnchor), content.bottomAnchor.constraint(equalTo: frame.bottomAnchor),
        ])
        contentView = frame
    }
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if KeyCommand.isClose(event) { dismiss(); return true }
        return super.performKeyEquivalent(with: event)
    }
    override func cancelOperation(_ sender: Any?) { dismiss() }
    override func resignKey() {
        super.resignKey()
        // A click anywhere else closes the panel, as a menu would.
        if isVisible && !keepOpen() { dismiss() }
    }
    func dismiss() {
        guard isVisible else { return }
        orderOut(nil)
        onClose()
    }
}

/// The main menu: About, Quit Command-Q, File > Close Command-W, Edit for the address fields, and a Window menu.
enum AppMenu {
    static func build() -> NSMenu {
        let main = NSMenu()
        func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            items.forEach(menu.addItem)
            item.submenu = menu
            main.addItem(item)
            return item
        }
        _ = submenu("Gaddi", [
            NSMenuItem(title: "About Gaddi", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: ""),
            .separator(),
            NSMenuItem(title: "Hide Gaddi", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"),
            .separator(),
            NSMenuItem(title: "Quit Gaddi", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"),
        ])
        _ = submenu("File", [NSMenuItem(title: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")])
        _ = submenu("Edit", [
            NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"),
            .separator(),
            NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"),
            NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"),
            NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"),
            NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"),
        ])
        let window = submenu("Window", [
            NSMenuItem(title: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"),
            NSMenuItem(title: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: ""),
            .separator(),
            NSMenuItem(title: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: ""),
        ])
        NSApp?.windowsMenu = window.submenu
        return main
    }
}
