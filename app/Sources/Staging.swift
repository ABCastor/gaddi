// STAGED: what the user turned on or added in the Allowed and Sites tabs and has not saved yet.
//
// Invariant: anything that lets agents do more without asking (a switch turned on, a site added to a switch, a site
// made a test zone, a zone made a sandbox, a drop that does any of these) is only staged here and never reaches the
// broker until the user presses Save, which signs all of it after ONE Touch ID; each message signed is the one the
// broker already verifies (kinds.set|<digest>|<ts>, zones.add|<site>|<ts>, sandbox.add|<site>|<ts>). Anything that only
// takes authority away (a switch turned off, a site removed, a zone removed, a sandbox ended) is applied at once with
// no Touch ID, and never carries a staged loosening with it: the tightening is built on the broker's own view alone.
import Foundation

struct Staged: Equatable {
    /// Switches turned on (mode "allow") and sites added to a switch's own list. Never a removal.
    var kinds = KindsEdits()
    /// Sites to become test zones, in the order they were added.
    var zones: [String] = []
    /// Test zones to become sandboxes.
    var sandboxes: [String] = []

    var count: Int { kinds.modes.count + kinds.added.values.reduce(0) { $0 + $1.count } + zones.count + sandboxes.count }
    var isEmpty: Bool { count == 0 }
}

/// What a press on a switch or a Remove does.
enum StageOutcome: Equatable {
    /// Nothing to do (already so).
    case none
    /// Staged, or a staged change taken back: nothing is sent.
    case staged
    /// A tightening to send now, unsigned: the broker's view with only this change.
    case tighten(KindsDraft)
    /// A zone to remove, or a sandbox to end, now.
    case removeZone(String)
    case endSandbox(String)
}

enum Staging {
    /// The listed switches: the ones whose sites kinds.set writes. Upload and sign-in sites are the remembered lists.
    static func listed(_ kind: String, in base: KindsView?) -> Bool {
        base?.switches.first { $0.kind == kind }?.listed ?? false
    }

    static func setSwitch(_ kind: String, on: Bool, base: KindsView?, staged: inout Staged) -> StageOutcome {
        guard let base, let entry = base.switches.first(where: { $0.kind == kind }) else { return .none }
        if on {
            guard entry.mode != "allow", staged.kinds.modes[kind] == nil else { return .none }
            staged.kinds.modes[kind] = "allow"
            return .staged
        }
        if staged.kinds.modes.removeValue(forKey: kind) != nil { return .staged }
        guard entry.mode == "allow" else { return .none }
        var edits = KindsEdits(); edits.modes[kind] = "ask"
        return .tighten(KindsDraft(base: base, edits: edits))
    }

    /// A site added to a switch, by address or by a drop. Only exact whole sites, only on a listed switch.
    static func addSite(_ raw: String, to kind: String, base: KindsView?, staged: inout Staged) -> StageOutcome {
        guard let base, let entry = base.switches.first(where: { $0.kind == kind }), entry.listed,
              let site = siteOrigin(raw), !entry.sites.contains(site), staged.kinds.added[kind]?.contains(site) != true else { return .none }
        staged.kinds.added[kind, default: []].insert(site)
        return .staged
    }

    /// Remove a switch's own site: a staged one is taken back; a saved one goes now, unsigned.
    static func removeSite(_ site: String, from kind: String, base: KindsView?, staged: inout Staged) -> StageOutcome {
        if staged.kinds.added[kind]?.remove(site) != nil {
            if staged.kinds.added[kind]?.isEmpty == true { staged.kinds.added[kind] = nil }
            return .staged
        }
        guard let base, let entry = base.switches.first(where: { $0.kind == kind }), entry.listed, entry.sites.contains(site) else { return .none }
        var edits = KindsEdits(); edits.removed[kind] = [site]
        return .tighten(KindsDraft(base: base, edits: edits))
    }

    static func addZone(_ raw: String, zones: [String], staged: inout Staged) -> StageOutcome {
        guard let site = siteOrigin(raw), !zones.contains(site), !staged.zones.contains(site) else { return .none }
        staged.zones.append(site)
        return .staged
    }

    static func removeZone(_ site: String, staged: inout Staged) -> StageOutcome {
        if let index = staged.zones.firstIndex(of: site) {
            staged.zones.remove(at: index); staged.sandboxes.removeAll { $0 == site }
            return .staged
        }
        return .removeZone(site)
    }

    static func setSandbox(_ site: String, on: Bool, zones: [String], sandbox: [String], staged: inout Staged) -> StageOutcome {
        if on {
            guard zones.contains(site) || staged.zones.contains(site), !sandbox.contains(site), !staged.sandboxes.contains(site) else { return .none }
            staged.sandboxes.append(site)
            return .staged
        }
        if let index = staged.sandboxes.firstIndex(of: site) { staged.sandboxes.remove(at: index); return .staged }
        return sandbox.contains(site) ? .endSandbox(site) : .none
    }

    /// Where a dragged site can land.
    enum Target: Equatable { case kind(String), zones }
    static func drop(_ site: String, on target: Target, base: KindsView?, zones: [String], staged: inout Staged) -> StageOutcome {
        switch target {
        case .kind(let kind): return addSite(site, to: kind, base: base, staged: &staged)
        case .zones: return addZone(site, zones: zones, staged: &staged)
        }
    }

    /// The broker's latest view may already hold what was staged (saved elsewhere, a card's Always allow): drop that.
    static func prune(_ staged: inout Staged, base: KindsView?, zones: [String], sandbox: [String]) {
        if let base {
            for entry in base.switches {
                if entry.mode == "allow" { staged.kinds.modes[entry.kind] = nil }
                if var added = staged.kinds.added[entry.kind] {
                    added.subtract(entry.sites)
                    staged.kinds.added[entry.kind] = added.isEmpty || !entry.listed ? nil : added
                }
            }
        }
        staged.zones.removeAll(where: zones.contains)
        staged.sandboxes.removeAll { sandbox.contains($0) || !(zones.contains($0) || staged.zones.contains($0)) }
    }

    /// The exact site an address names (scheme, host and port), or nil when no switch or zone could cover it.
    static func siteOrigin(_ raw: String) -> String? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !text.contains("|"), !text.contains(" ") else { return nil }
        return zoneOrigin(text.contains("://") ? text : "https://" + text)
    }

    /// STAGED-WORDS: one staged change, in the words both the Save bar and the Touch ID sheet use.
    enum Change: Equatable {
        case on(String)
        case site(String, String)
        case zone(String)
        case sandbox(String)
        var words: String {
            switch self {
            // STAGED-WORDS: a kind that starts running without asking is named with what can go wrong.
            case .on(let kind): return "Turn on \(KindWords.name(kind)): agents do it without asking on every site. \(KindWords.risk(kind))" /* STAGED_RISK_TEST_POINT */
            case .site(let kind, let site): return "Allow \(KindWords.name(kind)) on \(ApprovalWords.site(site)): agents do it there without asking. \(KindWords.risk(kind))"
            // The zone and sandbox words are the old app's sheets, in full (S9).
            case .zone(let site): return "Make \(ApprovalWords.site(site)) a test zone: agents sign in, upload, post, delete and change account settings there without asking until you remove it"
            case .sandbox(let site): return "Make \(ApprovalWords.site(site)) a sandbox: agents may also pay, buy, order, transfer and send messages there without asking, until you turn it off"
            }
        }
    }

    /// Every staged change, in the order the bar lists them. Built from the same Staged value Committer.save signs.
    static func changes(_ staged: Staged) -> [Change] {
        var out: [Change] = staged.kinds.modes.filter { $0.value == "allow" }.keys.sorted().map { .on($0) }
        for (kind, sites) in staged.kinds.added.sorted(by: { $0.key < $1.key }) { out += sites.sorted().map { .site(kind, $0) } }
        out += staged.zones.map { .zone($0) }
        out += staged.sandboxes.map { .sandbox($0) }
        return out
    }

    /// How many changes the Touch ID sheet names in full; the rest are counted, and the Save bar lists them all.
    static let promptNames = 3
    /// What the Touch ID sheet says for a Save. Invariant (STAGED-WORDS): it names every change, or names the first
    /// `promptNames` and ends "and N more, listed in Gaddi", which the host may only use while the bar lists them all
    /// (StagedHost.save opens the list before asking).
    static func prompt(_ changes: [Change]) -> String {
        let named = changes.prefix(promptNames).map(\.words)
        let more = changes.count > promptNames ? " and \(changes.count - promptNames) more, listed in Gaddi" : ""
        let head = changes.count == 1 ? "Save 1 change: " : "Save \(changes.count) changes: "
        return head + named.joined(separator: "; ") + more
    }

    /// STAGED-STALE: whether two views of the switches would sign the same thing: the same switches, each with the same
    /// list, and the same canonical text. The seven-day counts are display only and may differ.
    static func sameSigned(_ a: KindsView, _ b: KindsView) -> Bool {
        a.switches.map { "\($0.kind)|\($0.sitesFrom ?? "")" } == b.switches.map { "\($0.kind)|\($0.sitesFrom ?? "")" }
            && kindsCanonical(a.switches) == kindsCanonical(b.switches)
    }
}

/// STAGED: the host's side of the switches: a tightening sent now, and Save. AppController and tests/app/staged.swift
/// run this same code; only the hooks differ (the broker's queue and Touch ID in the app, a fake daemon, a queue the
/// test steps by hand and a software key in the test).
final class StagedHost {
    struct Hooks {
        /// One broker call. Runs on the work queue.
        var call: KindsSave.Call
        /// Runs a block on the broker's queue (serial, in order).
        var work: (@escaping () -> Void) -> Void
        /// Runs a block on the main thread, after what `work` already queued there.
        var main: (@escaping () -> Void) -> Void
        /// Reads the broker again and publishes the snapshot. Runs on the work queue.
        var refresh: () -> Void
        /// Puts the Save bar's full list on screen before a sheet that counts what it does not name.
        var showAll: () -> Void = {}
        /// One Touch ID with this reason, then `operation` on the work queue with a signer bound to it. The host's
        /// own rules (connected, key ready, not busy) apply; a thrown error is shown to the user.
        var authenticated: (String, @escaping (_ sign: @escaping (String) throws -> Data) throws -> Void) -> Void
    }
    let state: GaddiState
    let hooks: Hooks
    init(state: GaddiState, hooks: Hooks) { self.state = state; self.hooks = hooks }

    static let lookAgain = "Not saved: your settings changed since this screen was drawn. Look at them again, then press Save."

    /// STAGED: a switch turned off or a site removed goes to the broker now, with no Touch ID: it only takes authority
    /// away. Invariant (STAGED-STALE): it is built on the broker's own view read just before sending, never on what
    /// the screen last drew, so a second removal pressed before the first one's refresh keeps the first; and while it
    /// is on its way Save is unavailable (GaddiState.canSave), so no Save can sign the view from before it.
    func tighten(_ draft: KindsDraft) {
        guard state.canRemove else { return }
        let edits = draft.edits
        state.tightening += 1
        hooks.work { [hooks, state] in
            var failure: Error?
            do {
                guard let fresh = KindsView(try hooks.call("kinds.get", [:])) else { throw AppError("Gaddi returned invalid settings") }
                let next = KindsDraft(base: fresh, edits: edits)
                if next.changed { try Committer(call: hooks.call).tighten(next) }
            } catch { failure = error }
            hooks.refresh()
            let message = failure.map { "Not changed: \($0.localizedDescription)" }
            hooks.main {
                state.tightening -= 1
                if let message { state.saveError = message }
            }
        }
    }

    /// STAGED: Save. One Touch ID; then every staged change is signed with the message the broker already checks.
    /// Invariant (STAGED-STALE): after Touch ID the switches are read again, and nothing is signed unless they are
    /// still the ones the screen was drawn from (as a decision re-reads its pending action).
    func save() {
        let staged = state.staged
        guard !staged.isEmpty, state.canSave else { return }
        let base = state.kinds
        let changes = Staging.changes(staged)
        state.saveError = nil
        // STAGED-WORDS: a sheet that counts what it does not name is only shown while the bar lists every change.
        if changes.count > Staging.promptNames { state.saveListOpen = true; hooks.showAll() }
        hooks.authenticated(Staging.prompt(changes)) { [hooks, state] sign in
            if !staged.kinds.isEmpty, let base {
                guard let fresh = KindsView(try hooks.call("kinds.get", [:])) else { throw AppError("Gaddi returned invalid settings") }
                guard Staging.sameSigned(fresh, base) else {
                    hooks.main { state.saveError = Self.lookAgain }
                    return
                }
            }
            let refused = try Committer(call: hooks.call).save(staged, base: base, sign: sign)
            hooks.main {
                if state.staged == staged { state.staged = Staged(); state.saveListOpen = false }
                state.saveError = refused.isEmpty ? nil : "Not saved: " + refused.joined(separator: "; ")
            }
        }
    }
}

/// Sends what the tabs decided. The app and the checks use this same code: the checks pass a fake daemon and a
/// disposable software key, the app passes the broker and a Touch ID signature.
struct Committer {
    let call: KindsSave.Call

    /// STAGED: a tightening goes now, with no signature (KindsSave refuses to send a loosening unsigned).
    func tighten(_ draft: KindsDraft) throws { _ = try KindsSave.save(draft, call: call, sign: nil) }

    /// STAGED: Save. One `sign` (one Touch ID) signs every staged change; each is sent the way the broker checks it.
    /// Returns what the broker refused, in plain words; everything else was saved.
    func save(_ staged: Staged, base: KindsView?, sign: @escaping (String) throws -> Data) throws -> [String] {
        var refused: [String] = []
        if let base, !staged.kinds.isEmpty {
            let draft = KindsDraft(base: base, edits: staged.kinds)
            if draft.changed { _ = try KindsSave.save(draft, call: call, sign: sign) }
        }
        var zoned = Set<String>()
        for site in staged.zones {
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let signature = try sign(try zoneAddMessage(site: site, timestamp: ts))
            do {
                _ = try call("zones.add", ["site": site, "proof": ["ts": ts, "sig": signature.base64EncodedString()]])
                zoned.insert(site)
            } catch { refused.append("\(ApprovalWords.site(site)) cannot be a test zone (\(error.localizedDescription))") }
        }
        for site in staged.sandboxes {
            if staged.zones.contains(site) && !zoned.contains(site) { continue }
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let signature = try sign(try sandboxAddMessage(site: site, timestamp: ts))
            do { _ = try call("sandbox.add", ["site": site, "proof": ["ts": ts, "sig": signature.base64EncodedString()]]) }
            catch { refused.append("\(ApprovalWords.site(site)) cannot be a sandbox (\(error.localizedDescription))") }
        }
        return refused
    }
}
