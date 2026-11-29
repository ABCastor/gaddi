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

    /// What the Touch ID sheet says for a Save: every staged change, named.
    static func prompt(_ staged: Staged) -> String {
        var parts: [String] = []
        let on = staged.kinds.modes.keys.sorted().map(KindWords.short)
        if !on.isEmpty { parts.append("let agents do these without asking: \(on.joined(separator: ", "))") }
        for (kind, sites) in staged.kinds.added.sorted(by: { $0.key < $1.key }) {
            parts.append("allow \(KindWords.short(kind)) on \(sites.sorted().map(ApprovalWords.site).joined(separator: ", "))")
        }
        if !staged.zones.isEmpty {
            parts.append("make \(staged.zones.map(ApprovalWords.site).joined(separator: ", ")) a test zone (sign-in, uploads, posts, deletes and account changes there run without asking)")
        }
        if !staged.sandboxes.isEmpty {
            parts.append("make \(staged.sandboxes.map(ApprovalWords.site).joined(separator: ", ")) a sandbox (payments and messages there run without asking too)")
        }
        let sentence = parts.joined(separator: "; ")
        return sentence.prefix(1).uppercased() + sentence.dropFirst()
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
