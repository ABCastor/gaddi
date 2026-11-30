// COMMAND-W in the app: Command-W closes the window and the menu bar panel, Escape closes the panel, and the main menu
// the window installs carries File > Close on Command-W. Neither surface is ever put on screen: the key events are
// handed to each window's own performKeyEquivalent, the path AppKit takes for a key window, and the subclasses below
// only record that the close was asked for.
import AppKit

final class WatchedWindow: GaddiWindow {
    var closes = 0
    override func performClose(_ sender: Any?) { closes += 1 }
}
final class WatchedPanel: MenuPanel {
    var dismissals = 0
    override func dismiss() { dismissals += 1 }
}

@main struct WindowChecks {
    static func main() {
        _ = NSApplication.shared
        var passed = 0
        func check(_ condition: Bool, _ label: String) {
            guard condition else { fputs("FAIL \(label)\n", stderr); exit(1) }
            passed += 1; print("PASS \(label)")
        }
        func key(_ characters: String, _ flags: NSEvent.ModifierFlags, code: UInt16 = 13) -> NSEvent {
            NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil,
                             characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
        }
        let commandW = key("w", .command)
        check(KeyCommand.isClose(commandW) && KeyCommand.isClose(key("W", .command)), "Command-W is the close command")
        check(!KeyCommand.isClose(key("w", [])) && !KeyCommand.isClose(key("w", [.command, .shift])) && !KeyCommand.isClose(key("w", [.command, .option]))
              && !KeyCommand.isClose(key("w", .control)) && !KeyCommand.isClose(key("q", .command)),
              "only Command-W closes: not W alone, not Command-Shift-W or Command-Option-W, not Control-W or Command-Q")

        let window = WatchedWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
                                   styleMask: [.titled, .closable, .resizable, .nonactivatingPanel], backing: .buffered, defer: true)
        check(window.performKeyEquivalent(with: commandW) && window.closes == 1, "Command-W closes the window")
        _ = window.performKeyEquivalent(with: key("w", [.command, .shift]))
        check(window.closes == 1, "another chord leaves the window open")

        let panel = WatchedPanel(content: NSView())
        check(panel.performKeyEquivalent(with: commandW) && panel.dismissals == 1, "Command-W closes the menu bar panel")
        panel.cancelOperation(nil)
        check(panel.dismissals == 2, "Escape closes the menu bar panel")
        check(panel.styleMask.contains(.nonactivatingPanel) && panel.canBecomeKey && !panel.canBecomeMain,
              "the panel takes the keyboard without activating Gaddi")

        let menu = AppMenu.build()
        let close = menu.items.first { $0.title == "File" }?.submenu?.items.first { $0.title == "Close" }
        check(close?.keyEquivalent == "w" && close?.keyEquivalentModifierMask == .command && close?.action == #selector(NSWindow.performClose(_:)),
              "the main menu carries File > Close on Command-W")
        // HOLD-QUIET: each surface keeps its own tab; a hold arriving switches none the user is in.
        let state = GaddiState(version: "test")
        var snapshot = Snapshot()
        snapshot.approvals = [Approval(["id": "hold1", "kind": "click", "detail": "Delete fixture", "caller": "pi", "tab": 7,
                                        "url": "https://example.test/", "reason": "verb:delete",
                                        "expiresAt": Date().addingTimeInterval(600).timeIntervalSince1970 * 1000])!]
        state.update(snapshot)
        state.tabs = [.panel: .allowed, .window: .sites]
        state.windowShown(wasVisible: true)
        check(state.tab(.panel) == .allowed && state.tab(.window) == .sites, "HOLD-QUIET: a hold arriving changes no open surface's tab")
        state.windowShown(wasVisible: false)
        check(state.tab(.panel) == .allowed && state.tab(.window) == .now, "a window that was closed comes back on Now; the panel keeps its tab")
        // A request opened from a banner turns the window to Now once; the polls that follow leave the tab the user
        // then chose, and a list he widened stays wide.
        state.request("hold1")
        check(state.tab(.window) == .now && state.requestedID == "hold1", "a request opened from a banner shows on Now")
        state.tabs[.window] = .allowed; state.requestedID = nil
        state.request("hold1"); state.request("hold1")
        check(state.tab(.window) == .allowed && state.requestedID == nil && state.tab(.panel) == .allowed,
              "HOLD-QUIET: a request already opened switches no tab again when the broker is polled")
        state.request(nil); state.request("hold2")
        check(state.tab(.window) == .now && state.requestedID == "hold2", "another request opened from a banner shows on Now")
        state.choose(.more, on: .panel)
        check(state.tab(.panel) == .more && state.tab(.window) == .now, "choosing a tab in one surface leaves the other's")
        print("== app window: \(passed) passed, 0 failed")
    }
}
