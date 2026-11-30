// More: approving from the user's phone (its switch, what it may and may never do, the honest limit, its last
// answers), about (version, the broker and the extension), and Quit. Turning the phone on asks the user to compare the
// key's fingerprint and then Touch ID; turning it off only removes authority, so it asks for none.
import AppKit
import SwiftUI

struct PhoneTile: View {
    static let title = "Approving from your phone"
    let status: RemoteStatus
    let decisions: [RemoteDecision]
    let canTurnOn: Bool
    let canTurnOff: Bool
    let turnOn: () -> Void
    let turnOff: () -> Void

    var body: some View {
        TileChrome {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Words(Self.title, size: 13.5, weight: .semibold, lines: 1)
                    Spacer(minLength: 0)
                    // Off: the switch asks for the fingerprint check and Touch ID. On: it ends at once.
                    GSwitch(name: Self.title, on: status.enabled,
                            enabled: status.enabled ? canTurnOff : canTurnOn && status.candidate != nil) { on in
                        if on { turnOn() } else { turnOff() }
                    }
                    .padding(.trailing, -6)
                }
                if status.enabled {
                    let since = status.enabledAt.map { ", since \(displayDayAndTime($0))" } ?? ""
                    let key = status.fingerprint.map(shortFingerprint) ?? "unknown"
                    Words("On\(since). It answers to the key \(key). Requests it can answer say so on their card.", size: 12)
                } else {
                    Words("Off. Turn it on to approve uploads, posts and deletes on the pages an agent names, and session grants of up to 2 hours, from your phone.", size: 12, color: CF.quiet)
                    Words("Payments, purchases, sign-in, security pages and sending messages always need Touch ID on this Mac.", size: 12, color: CF.quiet)
                    Words("The limit: a program running as you on this Mac that can read the phone approver's key could approve these requests too.", size: 12, color: CF.quiet)
                    Words(status.candidate.map { "A key from your phone approver is waiting: \(shortFingerprint($0)). Check that your phone approver shows the same digits." }
                          ?? "No key from a phone approver has been found yet.", size: 12, weight: .medium, figures: true)
                }
                if !decisions.isEmpty {
                    Words("Answered from your phone", size: 12, weight: .semibold, color: CF.quiet).padding(.top, 4)
                    ForEach(Array(decisions.enumerated()), id: \.offset) { _, decision in
                        Words(decision.line, size: 11.5, color: decision.approved ? CF.ink : CF.quiet, figures: true)
                    }
                }
            }
        }
    }
}

struct AboutTile: View {
    @ObservedObject var state: GaddiState
    var body: some View {
        TileChrome {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Words("Gaddi", size: 13.5, weight: .semibold, lines: 1)
                    Flag(text: state.version, tone: .quiet)
                }
                row(state.connected ? "Connected to the Gaddi broker." : state.connectionText, good: state.connected)
                switch state.extensionConnected {
                case .some(true): row("The Chrome extension is connected.", good: true)
                case .some(false): row("The Chrome extension is not connected. Open Chrome to reconnect it.", good: false)
                case .none: row("The Chrome extension's state is not known yet.", good: nil)
                }
                if let note = state.chromeNote { Words("Last note about Chrome: \(note)", size: 11.5, color: CF.quiet) }
            }
        }
    }
    private func row(_ text: String, good: Bool?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Circle().fill(good == true ? CF.machine : good == false ? CF.human : CF.faint).frame(width: 6, height: 6).accessibilityHidden(true)
            Words(text, size: 12, color: good == false ? CF.humanText : CF.ink)
        }
    }
}

/// TAKE-BACK: one step back to asking: all six switches off, after one confirmation, with no Touch ID.
struct TakeBackTile: View {
    @ObservedObject var state: GaddiState
    var body: some View {
        let on = (state.kinds?.switches ?? []).filter { $0.mode == "allow" }.count
        TileChrome {
            VStack(alignment: .leading, spacing: 6) {
                Words("Ask for everything again", size: 13.5, weight: .semibold, lines: 1)
                Words(on == 0 ? "Every switch is off: agents ask before each of these."
                      : "Turns all six switches off at once, so agents ask again before scripts, cart and checkout, sign-ins, uploads, posts and deletes. Sites you allowed, test zones and remembered sends stay; remove those one by one.",
                      size: 12, color: CF.quiet)
                if state.confirmTakeBack {
                    Words(on == 1 ? "Turn off the 1 switch that is on?" : "Turn off the \(on) switches that are on?",
                          size: 12, weight: .semibold, figures: true)
                    HStack(spacing: 6) {
                        Spacer(minLength: 0)
                        GButton("Cancel", style: .plain) { withAnimation(CF.animation) { state.confirmTakeBack = false } }
                        GButton("Turn them off", style: .plain, enabled: state.canRemove) { state.askForEverything() }
                    }
                } else {
                    HStack {
                        Spacer(minLength: 0)
                        GButton("Ask for everything again", style: .plain, enabled: on > 0 && state.canRemove) {
                            withAnimation(CF.animation) { state.confirmTakeBack = true }
                        }
                    }
                }
            }
        }
    }
}

struct MoreTab: View {
    @ObservedObject var state: GaddiState
    var wide = false

    private var phone: some View {
        PhoneTile(status: state.snapshot.remote, decisions: state.snapshot.remoteDecisions,
                  canTurnOn: state.canDecide, canTurnOff: state.canRemove,
                  turnOn: state.actions.remoteOn, turnOff: state.actions.remoteOff)
    }

    var body: some View {
        if wide {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: Metrics.gap) {
                    SectionTitle(text: "Phone"); phone
                    SectionTitle(text: "Switches"); TakeBackTile(state: state)
                }.frame(maxWidth: .infinity, alignment: .topLeading)
                VStack(alignment: .leading, spacing: Metrics.gap) { SectionTitle(text: "About"); AboutTile(state: state) }.frame(maxWidth: .infinity, alignment: .topLeading)
            }
        } else {
            VStack(alignment: .leading, spacing: Metrics.gap) {
                SectionTitle(text: "Phone")
                phone
                SectionTitle(text: "Switches")
                TakeBackTile(state: state)
                SectionTitle(text: "About")
                AboutTile(state: state)
            }
        }
    }
}
