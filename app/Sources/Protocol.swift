import Foundation
import CryptoKit
import CoreFoundation

func string(_ value: Any?) -> String? {
    if let value = value as? String { return value }
    if let value = value as? NSNumber { return value.stringValue }
    return nil
}
func instant(_ value: Any?) -> Date? {
    if let number = value as? NSNumber { return Date(timeIntervalSince1970: number.doubleValue / 1000) }
    guard let text = value as? String else { return nil }
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return parser.date(from: text) ?? ISO8601DateFormatter().date(from: text)
}
func displayTime(_ date: Date) -> String {
    let formatter = DateFormatter()
    // Minutes are what a ten-minute window needs; seconds only add noise.
    formatter.timeStyle = .short
    return formatter.string(from: date)
}
/// A standing choice can be days old, so it says the day as well.
func displayDayAndTime(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.dateStyle = .medium
    formatter.timeStyle = .short
    return formatter.string(from: date)
}

struct ApprovalBox: Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    init?(_ value: Any?) {
        guard let object = value as? JSONObject else { return nil }
        func number(_ key: String) -> Double? {
            guard let value = object[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
                  value.doubleValue.isFinite else { return nil }
            return value.doubleValue
        }
        guard let x = number("x"), let y = number("y"), let width = number("width"), let height = number("height"),
              x >= 0, y >= 0, width > 0, height > 0, (x + width).isFinite, (y + height).isFinite else { return nil }
        self.x = x; self.y = y; self.width = width; self.height = height
    }
}

/// DRAG-PICTURE: a drag's two marks, where it picks up and where it lets go, in the capture's pixels. Both or none.
struct ApprovalDrag: Equatable {
    let from: ApprovalBox
    let to: ApprovalBox
    init?(_ value: Any?) {
        guard let object = value as? JSONObject, let from = ApprovalBox(object["from"]), let to = ApprovalBox(object["to"]) else { return nil }
        self.from = from; self.to = to
    }
}

struct Approval: Equatable {
    let id: String
    let kind: String
    let tab: String
    let detail: String
    let reason: String
    let caller: String
    let url: String
    let site: String?
    let rememberable: Bool
    let expiresAt: Date?
    let imagePath: String?
    let box: ApprovalBox?
    /// DRAG-PICTURE: a drag's start and end marks, in place of `box`. A record carrying both kinds of mark is ambiguous,
    /// so neither is kept and the card shows no picture.
    let drag: ApprovalDrag?
    /// Who asked and why, as the broker cleaned it (daemon/approvals.ts ApprovalContext). Display only: the
    /// agent harness, its chat and project as the harness named them, and the agent's own one-line purpose.
    /// None of it is in the signed message below.
    let agent: String
    let chat: String?
    let project: String?
    let why: String?
    /// What approving gives, in the broker's words ("This one action, once. ...").
    let allows: String?
    /// GRANT-ORIGIN: the exact scope a grant from this card covers (scheme://host[:port], plus a path prefix), and the
    /// broker's one plain line naming a sibling site the agent worked on that it does not cover. Display only.
    let covers: [String]
    let originHint: String?
    /// KIND-CARD: the one at-stake line the broker sends for paying, sending and account security (display only),
    /// and the "Always allow <kind> on <site>" choice it offers. The broker decides both; the app never computes them.
    let atStake: String?
    let alwaysKind: AlwaysKind?
    init?(_ object: JSONObject) {
        guard let id = string(object["id"]), let kind = object["kind"] as? String,
              let detail = object["detail"] as? String else { return nil }
        self.id = id; self.kind = kind; self.detail = detail
        let context = object["context"] as? JSONObject ?? [:]
        func text(_ value: Any?) -> String? {
            guard let raw = value as? String else { return nil }
            let line = displayLine(raw)
            return line.isEmpty ? nil : line
        }
        agent = text(context["agent"]) ?? text(object["caller"]) ?? "unknown"
        chat = text(context["chat"]); project = text(context["project"])
        // A session grant's purpose is its signed label; a request from before context still shows it as the why.
        why = text(context["why"]) ?? (kind == "grant" ? ApprovalWords.grantParts(detail).label.flatMap(text) : nil)
        allows = text(object["allows"])
        let scope = object["scope"] as? JSONObject ?? [:]
        covers = ((scope["covers"] as? [Any]) ?? []).compactMap { $0 as? String }.map(displayLine).filter { !$0.isEmpty }
        originHint = text(scope["hint"])
        atStake = text(object["atStake"])
        alwaysKind = AlwaysKind(object["alwaysKind"])
        tab = string(object["tab"]) ?? ""
        reason = object["reason"] as? String ?? "No reason supplied"
        caller = object["caller"] as? String ?? "unknown"
        url = object["url"] as? String ?? ""
        site = object["site"] as? String
        rememberable = object["rememberable"] as? Bool ?? false
        expiresAt = instant(object["expiresAt"] ?? object["expires"])
        imagePath = (object["imagePath"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let ambiguous = object["box"] != nil && object["drag"] != nil
        box = ambiguous ? nil : ApprovalBox(object["box"])
        drag = ambiguous ? nil : ApprovalDrag(object["drag"])
    }
    var sendPermission: SendPermission? {
        guard rememberable, let site else { return nil }
        return SendPermission(["site": site, "kind": kind, "reason": reason])
    }
    var uploadSite: String? {
        guard rememberable, kind == "upload", reason == "upload of a local file", let site,
              !site.isEmpty, !site.contains("|") else { return nil }
        return site
    }
    var canRemember: Bool { kind == "signin" && site != nil || sendPermission != nil || uploadSite != nil }
    /// KIND-CARD: the broker's "Always allow <kind> on <site>", when this card has no older Always allow of its own
    /// (the broker signs those first, daemon/proof.ts approvalMessage).
    var alwaysAllow: AlwaysKind? { canRemember ? nil : alwaysKind }
    /// TEST-ZONE: the whole sites this request could be answered for, for good, by making them test zones.
    /// Only the holds a zone can waive offer it: a grant request, an upload, or a post/delete control. The broker
    /// checks every site again (protected sites and addresses are refused there).
    var zoneSites: [String] {
        func origin(_ text: String) -> String? {
            zoneOrigin(text)
        }
        if kind == "grant" {
            // Rule lines read "post on app.todoist.com/x" (https implied) or "post on http://localhost:3000".
            let sites = ApprovalWords.grantParts(detail).rules.compactMap { line -> String? in
                guard let range = line.range(of: " on ") else { return nil }
                let place = String(line[range.upperBound...])
                return origin(place.hasPrefix("http://") ? place : "https://" + place)
            }
            return Array(NSOrderedSet(array: sites)) as? [String] ?? []
        }
        // The same lists as daemon/grants.ts ZONE_VERBS and ZONE_PAGES; the broker decides, this only offers the button.
        let verbs = ["post", "publish", "pubblica", "share", "condividi", "delete", "delete forever", "delete permanently",
                     "remove", "elimina", "elimina definitivamente", "cancella", "rimuovi",
                     "close account", "delete account", "chiudi conto", "chiudi account", "elimina account",
                     "change password", "update password", "reset password", "cambia password", "modifica password", "reimposta password",
                     "turn off 2-step verification", "remove phone", "add recovery", "disattiva verifica in due passaggi",
                     "unsubscribe", "cancel subscription", "disdici", "annulla abbonamento", "annulla iscrizione"]
        let pages = ["/settings/security", "/security", "/sicurezza", "/delete-account", "/close-account", "/elimina-account",
                     "/chiudi-conto", "/unsubscribe", "/disdett"]
        let waivable = kind == "upload" && reason == "upload of a local file" || kind == "signin"
            || kind == "click" && verbs.contains { reason == "verb:" + $0 }
            || kind == "press" && verbs.contains { reason == "enter-submits:" + $0 }
            || pages.contains { reason == "url-pattern:" + $0 }
        guard waivable, let site = origin(url) else { return [] }
        return [site]
    }
    var expired: Bool { expiresAt.map { $0 <= Date() } ?? true }
    /// "Pi · Garmin cleanup": the harness and, when known, the chat. Banners and the review window group by it.
    var who: String { chat.map { "\(agent) · \($0)" } ?? agent }

    /// What the banner says under who asked: the card's heading and where, starting with the verb
    /// ("Click “Delete test item” on example.com"). The policy's own reason string never reaches a surface the user reads.
    func notification() -> String {
        let words = ApprovalWords.title(self)
        let verb = words.verb.prefix(1).uppercased() + words.verb.dropFirst()
        guard kind == "grant" else { return "\(verb) \(words.object) \(ApprovalWords.place(self))" }
        // A session grant names what it would allow: its first two rules, then how many more.
        let rules = ApprovalWords.grantParts(detail).rules
        let more = rules.count > 2 ? " and \(rules.count - 2) more" : ""
        return "\(verb) \(words.object): \(rules.prefix(2).joined(separator: ", "))\(more)"
    }
    func signingMessage(verb: String, timestamp: Int64, remember: Bool = false) throws -> String {
        guard ["grant", "deny"].contains(verb) else { throw AppError("Invalid approval decision") }
        // Bind human proof to the exact UTF-8 detail, kind, tab, ID and millisecond timestamp.
        // Delimiters in identity fields would make the signed tuple ambiguous, so refuse them.
        guard [id, kind, tab].allSatisfy({ !$0.contains("|") }) else { throw AppError("Invalid approval identity") }
        let digest = SHA256.hash(data: Data(detail.utf8)).map { String(format: "%02x", $0) }.joined()
        let message = "\(verb)|\(id)|\(kind)|\(tab)|\(digest)|\(timestamp)"
        guard remember else { return message }
        // KIND-CARD: Always allow <kind> on <site> signs its kind and exact site in a form no other remember shares.
        if verb == "grant", let always = alwaysAllow { return "\(message)|remember-kind|\(always.kind)|\(always.site)" }
        guard verb == "grant", canRemember, let site, !site.isEmpty, !site.contains("|") else {
            throw AppError("Only a sign-in, eligible send or eligible upload grant can remember a site")
        }
        return kind == "signin" || kind == "upload" ? "\(message)|remember|\(site)" : "\(message)|remember|\(site)|\(reason)"
    }
}

/// One line of display text: control and direction-changing characters become spaces, runs of space collapse.
func displayLine(_ raw: String) -> String {
    let scalars = raw.unicodeScalars.map { scalar -> Character in
        CharacterSet.controlCharacters.contains(scalar) || (0x200B...0x200F).contains(scalar.value)
            || (0x2028...0x202E).contains(scalar.value) || (0x2066...0x2069).contains(scalar.value) || scalar.value == 0xFEFF
            ? " " : Character(scalar)
    }
    return String(scalars).split(whereSeparator: { $0 == " " }).joined(separator: " ")
}

func signinRevokeMessage(site: String, timestamp: Int64) throws -> String {
    guard !site.isEmpty, !site.contains("|") else { throw AppError("Invalid sign-in origin") }
    return "signin.revoke|\(site)|\(timestamp)"
}

/// The exact origin the broker would name for an address (lowercase host, default port dropped), or nil when a
/// test zone could never cover it.
func zoneOrigin(_ text: String) -> String? {
    guard let url = URL(string: text), let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(),
          scheme == "https" || scheme == "http" && ["localhost", "127.0.0.1"].contains(host) else { return nil }
    let port = url.port.flatMap { (scheme == "https" && $0 == 443) || (scheme == "http" && $0 == 80) ? nil : $0 }
    return "\(scheme)://\(host)\(port.map { ":\($0)" } ?? "")"
}

/// TEST-ZONE: what Touch ID signs to make a whole site a test zone.
func zoneAddMessage(site: String, timestamp: Int64) throws -> String {
    guard !site.isEmpty, !site.contains("|") else { throw AppError("Invalid test zone site") }
    return "zones.add|\(site)|\(timestamp)"
}

/// SANDBOX: what Touch ID signs to make a test zone a sandbox, where payments and sends run without asking too.
/// A message of its own, so a zones.add signature can never turn a sandbox on.
func sandboxAddMessage(site: String, timestamp: Int64) throws -> String {
    guard !site.isEmpty, !site.contains("|") else { throw AppError("Invalid sandbox site") }
    return "sandbox.add|\(site)|\(timestamp)"
}

func uploadRevokeMessage(site: String, timestamp: Int64) throws -> String {
    guard !site.isEmpty, !site.contains("|") else { throw AppError("Invalid upload origin") }
    return "uploads.revoke|\(site)|\(timestamp)"
}

struct SendPermission: Equatable {
    let site: String
    let kind: String
    let reason: String
    init?(_ object: JSONObject) {
        guard let site = object["site"] as? String, !site.isEmpty, !site.contains("|"),
              let kind = object["kind"] as? String, let reason = object["reason"] as? String,
              ["send", "send now", "invia", "invia ora"].contains(where: {
                  reason == (kind == "click" ? "verb:" : kind == "press" ? "enter-submits:" : "invalid:") + $0
              }), ["click", "press"].contains(kind) else { return nil }
        self.site = site; self.kind = kind; self.reason = reason
    }
    var label: String { kind == "press" ? "Send with Enter" : "Send button" }
    var parameters: JSONObject { ["site": site, "kind": kind, "reason": reason] }
    func revokeMessage(timestamp: Int64) -> String { "sends.revoke|\(site)|\(kind)|\(reason)|\(timestamp)" }
}

// ---------------------------------------------------------------- KIND-SETTINGS: what agents may do without asking

/// The six things the user may let agents do without asking (daemon/kinds.ts SWITCHABLE). Everything else always asks.
let switchableKinds = ["script", "checkout", "upload", "delete", "post", "signin"]

/// KIND-CARD: the broker's "Always allow <kind> on <site>" offer: one switchable kind on one exact site.
struct AlwaysKind: Equatable {
    let kind: String
    let site: String
    init?(_ value: Any?) {
        guard let object = value as? JSONObject, let kind = object["kind"] as? String, switchableKinds.contains(kind),
              let site = object["site"] as? String, !site.contains("|"), zoneOrigin(site) == site else { return nil }
        self.kind = kind; self.site = site
    }
}

/// One switch as the broker reports it: ask or allow, the sites where it is allowed, and how often it asked lately.
struct KindSwitch: Equatable {
    let kind: String
    var mode: String
    var sites: [String]
    let asked7d: Int
    /// "uploads.remember" or "signin.remember": these sites are the remembered lists, removed with their own revoke
    /// call, never by kinds.set. nil: the sites belong to this switch and Save writes them.
    let sitesFrom: String?
    var listed: Bool { sitesFrom == nil }
    init?(_ value: Any?) {
        guard let object = value as? JSONObject, let kind = object["kind"] as? String, !kind.isEmpty, !kind.contains("|"),
              let mode = object["mode"] as? String, ["ask", "allow"].contains(mode),
              let sites = object["sites"] as? [String], sites.allSatisfy({ !$0.isEmpty && !$0.contains("|") && !$0.contains("\n") }),
              let asked = object["asked7d"] as? NSNumber, CFGetTypeID(asked) != CFBooleanGetTypeID(), asked.intValue >= 0 else { return nil }
        let from = object["sitesFrom"] as? String
        guard object["sitesFrom"] == nil || from == "uploads.remember" || from == "signin.remember" else { return nil }
        self.kind = kind; self.mode = mode; self.sites = sites; self.asked7d = asked.intValue; self.sitesFrom = from
    }
}

/// KIND-SETTINGS: what kinds.get, kinds.set and every kinds.changed event carry.
struct KindsView: Equatable {
    let switches: [KindSwitch]
    /// The kinds that always ask and have no setting (money, send, account, extension, custom).
    let alwaysAsks: [String]
    let alwaysAsked: [String: Int]
    init?(_ object: JSONObject) {
        guard let rows = object["switches"] as? [Any], !rows.isEmpty else { return nil }
        let switches = rows.compactMap(KindSwitch.init)
        // A switch the app cannot read is authority the user cannot see, so a malformed view is refused whole.
        guard switches.count == rows.count, Set(switches.map(\.kind)).count == switches.count else { return nil }
        let fixed = (object["alwaysAsks"] as? [Any] ?? []).compactMap { ($0 as? JSONObject)?["kind"] as? String }
        self.switches = switches; alwaysAsks = fixed
        // Display only: how often each of those asked in the last seven days, for its flag.
        var counts: [String: Int] = [:]
        for row in object["alwaysAsks"] as? [Any] ?? [] {
            guard let row = row as? JSONObject, let kind = row["kind"] as? String, let asked = row["asked7d"] as? NSNumber,
                  CFGetTypeID(asked) != CFBooleanGetTypeID(), asked.intValue >= 0 else { continue }
            counts[kind] = asked.intValue
        }
        alwaysAsked = counts
    }
    var allowed: [KindSwitch] { switches.filter { $0.mode == "allow" } }
}

/// KIND-SIGNED: the text a change's Touch ID signature binds, built from exactly the settings the pane shows, the way
/// daemon/kinds.ts canonicalKinds builds it: one line per allowed switch (`script=allow`) and per listed site
/// (`checkout@https://shop.example`), sorted by UTF-16 code units, joined by a newline, empty when every switch asks.
/// Sites from the remembered upload and sign-in lists are not part of it: kinds.set never writes those.
func kindsCanonical(_ switches: [KindSwitch]) -> String {
    var lines: [String] = []
    for entry in switches {
        if entry.mode == "allow" { lines.append("\(entry.kind)=allow") }
        if entry.listed { for site in Set(entry.sites) { lines.append("\(entry.kind)@\(site)") } }
    }
    return lines.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }.joined(separator: "\n")
}
func kindsDigest(_ canonical: String) -> String {
    SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
}
/// KIND-SIGNED: what Touch ID signs to save settings that let agents do more.
func kindsSetMessage(digest: String, timestamp: Int64) throws -> String {
    // A SHA-256 digest in lowercase hex: the same 64-digit shape as a key fingerprint.
    guard isKeyFingerprint(digest) else { throw AppError("Invalid settings digest") }
    return "kinds.set|\(digest)|\(timestamp)"
}

/// The pane's pending edits, applied by one Save. Only the user's own edits are kept: what the pane shows is always
/// the broker's latest view with these on top, so a change saved elsewhere (a card's Always allow) is never undone.
struct KindsEdits: Equatable {
    var modes: [String: String] = [:]
    /// Sites taken off a switch's own list (never the remembered upload and sign-in lists, which have their own revoke).
    var removed: [String: Set<String>] = [:]
    /// Sites put on a switch's own list (staged until Save; never the remembered upload and sign-in lists).
    var added: [String: Set<String>] = [:]
    var isEmpty: Bool { modes.isEmpty && removed.isEmpty && added.isEmpty }
}
struct KindsDraft: Equatable {
    let base: KindsView
    let edits: KindsEdits
    var switches: [KindSwitch] {
        base.switches.map { entry in
            var shown = entry
            if let mode = edits.modes[entry.kind] { shown.mode = mode }
            if entry.listed, let gone = edits.removed[entry.kind] { shown.sites = entry.sites.filter { !gone.contains($0) } }
            if entry.listed, let more = edits.added[entry.kind] { shown.sites += more.subtracting(shown.sites).sorted() }
            return shown
        }
    }
    var canonical: String { kindsCanonical(switches) }
    var digest: String { kindsDigest(canonical) }
    /// Whether Save would change anything the broker stores.
    var changed: Bool { canonical != kindsCanonical(base.switches) }
    /// Whether Reset to defaults would change anything: every switch asks and no switch lists a site of its own.
    var isDefault: Bool { canonical.isEmpty }
    /// The complete new settings for kinds.preview and kinds.set (daemon/kinds.ts KindSettings): allowed switches, and
    /// the sites of the switches that own their list. Ask is the default, so it is left out.
    var settings: JSONObject {
        var out: JSONObject = [:]
        for entry in switches {
            var item: JSONObject = [:]
            if entry.mode == "allow" { item["mode"] = "allow" }
            if entry.listed && !entry.sites.isEmpty { item["sites"] = Array(Set(entry.sites)).sorted() }
            if !item.isEmpty { out[entry.kind] = item }
        }
        return out
    }
    /// Reset to defaults: every switch back to ask and every switch's own sites removed. Remembered upload and sign-in
    /// sites stay; they are removed one by one with their own Remove.
    static func reset(_ base: KindsView) -> KindsEdits {
        var edits = KindsEdits()
        for entry in base.switches {
            edits.modes[entry.kind] = "ask"
            if entry.listed && !entry.sites.isEmpty { edits.removed[entry.kind] = Set(entry.sites) }
        }
        return edits
    }
}

/// What the broker says a change would sign, and whether it lets agents do more (kinds.preview).
struct KindsPreview: Equatable {
    let canonical: String
    let digest: String
    let loosens: Bool
    init?(_ object: JSONObject) {
        guard let canonical = object["canonical"] as? String, let digest = object["digest"] as? String,
              let loosens = object["loosens"] as? Bool else { return nil }
        self.canonical = canonical; self.digest = digest; self.loosens = loosens
    }
}

/// KIND-SIGNED: Save, the same for the app and its tests (which pass a fake daemon and a disposable software key).
enum KindsSave {
    typealias Call = (String, JSONObject) throws -> JSONObject
    /// Asks the broker what this change would sign. Invariant: the broker's text must be exactly the one built here
    /// from what the user sees, so a Touch ID signature can only ever bind the settings on screen.
    static func preview(_ draft: KindsDraft, call: Call) throws -> KindsPreview {
        guard let preview = KindsPreview(try call("kinds.preview", ["kinds": draft.settings])) else {
            throw AppError("Gaddi returned an invalid settings preview")
        }
        guard preview.canonical == draft.canonical, preview.digest == draft.digest else {
            throw AppError("Gaddi described these settings differently from what is shown; nothing was saved")
        }
        return preview
    }
    /// Previews again, then sends kinds.set: signed over kinds.set|<digest>|<ts> when the change lets agents do more,
    /// with no signature when it only takes authority away. `sign` is nil when no Touch ID was asked for; a change that
    /// loosens is then refused here and never sent unsigned.
    static func save(_ draft: KindsDraft, call: Call, sign: ((String) throws -> Data)?) throws -> KindsView {
        let preview = try preview(draft, call: call)
        var parameters: JSONObject = ["kinds": draft.settings]
        if preview.loosens {
            guard let sign else { throw AppError("This change lets agents do more, so it needs Touch ID. Press Save again.") }
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let signature = try sign(try kindsSetMessage(digest: draft.digest, timestamp: ts))
            parameters["proof"] = ["ts": ts, "sig": signature.base64EncodedString()]
        }
        guard let view = KindsView(try call("kinds.set", parameters)) else { throw AppError("Gaddi returned invalid settings") }
        return view
    }
}

/// An owner-approved, time-limited permission for one chat. The broker never sends the chat's
/// identity: the panel shows who asked, what is waived and until when, and can end it at once.
struct SessionGrant: Equatable {
    let id: String
    let caller: String
    let label: String?
    /// Canonical rules, e.g. "upload https://github.com/settings".
    let rules: [String]
    let expiresAt: Date
    /// "remote" when the user's other device approved it; nil when he did with Touch ID.
    let approver: String?
    init?(_ object: JSONObject) {
        guard let id = string(object["id"]), !id.isEmpty, let rules = object["rules"] as? [String], !rules.isEmpty,
              let expiresAt = instant(object["expiresAt"]) else { return nil }
        self.id = id; self.rules = rules; self.expiresAt = expiresAt
        caller = object["caller"] as? String ?? "unknown"
        label = (object["label"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        approver = (object["approver"] as? String).flatMap { $0 == "remote" ? $0 : nil }
    }
    var expired: Bool { expiresAt <= Date() }
}

/// A key fingerprint is the sha256 of the key in DER form: 64 lowercase hex digits. Anything else is never shown or signed.
func isKeyFingerprint(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}
/// The first sixteen digits in groups of four: what the user compares with what his phone approver shows him.
func shortFingerprint(_ value: String) -> String {
    let digits = Array(value.prefix(16))
    return stride(from: 0, to: digits.count, by: 4).map { String(digits[$0..<min($0 + 4, digits.count)]) }.joined(separator: " ")
}
/// What Touch ID signs to turn the phone approver on: the exact key, named by its full fingerprint, and the time.
func remoteEnableMessage(fingerprint: String, timestamp: Int64) throws -> String {
    guard isKeyFingerprint(fingerprint) else { throw AppError("Invalid key fingerprint") }
    return "remote.enable|\(fingerprint)|\(timestamp)"
}

/// Approving some requests from the user's other device (a program of his, such as a Telegram bot). Off unless he
/// turned it on here with Touch ID. `candidate` is the key that program left for Gaddi: it authorizes nothing until
/// he turns it on.
struct RemoteStatus: Equatable {
    var enabled = false
    var fingerprint: String?
    var enabledAt: Date?
    var candidate: String?
    init() {}
    init?(_ object: JSONObject) {
        guard let enabled = object["enabled"] as? Bool else { return nil }
        self.enabled = enabled
        // A fingerprint the app cannot read as one is dropped, never shown: a damaged key must not look trusted.
        fingerprint = (object["fingerprint"] as? String).flatMap { isKeyFingerprint($0) ? $0 : nil }
        enabledAt = instant(object["enabledAt"])
        candidate = ((object["candidate"] as? JSONObject)?["fingerprint"] as? String).flatMap { isKeyFingerprint($0) ? $0 : nil }
    }
}

/// One request the user's other device answered, as the panel lists it.
struct RemoteDecision: Equatable {
    let approval: Approval
    let approved: Bool
    let at: Date
    init?(_ object: JSONObject) {
        guard object["by"] as? String == "remote", let status = object["status"] as? String,
              ["granted", "used", "denied"].contains(status), let approval = Approval(object),
              let at = instant(object["decidedAt"] ?? object["resolvedAt"]) else { return nil }
        self.approval = approval; self.approved = status != "denied"; self.at = at
    }
}

struct Snapshot: Equatable {
    var approvals: [Approval] = []
    var rememberedSignins: [String] = []
    var rememberedSends: [SendPermission] = []
    var rememberedUploads: [String] = []
    /// Sites the user made test zones: uploads, posts and deletes there run without asking, for every agent.
    var zones: [String] = []
    /// SANDBOX: the zones that are also sandboxes: payments, purchases and sends run there without asking too.
    var sandbox: [String] = []
    var grants: [SessionGrant] = []
    var remote = RemoteStatus()
    /// The waiting approvals the user's other device may also answer.
    var remoteApprovable = Set<String>()
    /// The last answers that device gave, newest first.
    var remoteDecisions: [RemoteDecision] = []
    /// OWNER-NEEDED: sign-ins waiting for the user's own hand (security key, passkey, phone, code, 1Password).
    var ownerNotices: [OwnerNotice] = []
    /// KIND-SETTINGS: the switches, or nil from a broker that has none.
    var kinds: KindsView?
}

/// OWNER-NEEDED: the broker's "Gaddi needs you on <origin>: <reason>". It is information, never a decision: clicking it
/// only asks the broker to show that tab (owner.show), dismissing it does nothing, and neither counts as consent or as
/// a completed sign-in. Anything that is not an exact http(s) origin with a short one-line reason is refused, so a
/// notice can never carry a URL path or query, a username or a secret.
struct OwnerNotice: Equatable {
    let id: String
    let tab: Int
    let origin: String
    let step: String
    let reason: String
    let expiresAt: Date
    init?(_ row: JSONObject) {
        guard let id = string(row["id"]), id.hasPrefix("own-"), approvalRequestID(id) != nil,
              let tab = row["tab"] as? Int, tab >= 0,
              let origin = string(row["origin"]), let url = URL(string: origin), ["http", "https"].contains(url.scheme ?? ""),
              url.host != nil, url.user == nil, url.password == nil, url.path.isEmpty, url.query == nil, url.fragment == nil,
              let step = string(row["step"]), !step.isEmpty, step.count <= 32, step.allSatisfy({ $0.isLetter || $0.isNumber }),
              let reason = string(row["reason"]), !reason.isEmpty, reason.count <= 120, !reason.contains(where: \.isNewline),
              let expiresAt = instant(row["expiresAt"]) else { return nil }
        self.id = id; self.tab = tab; self.origin = origin; self.step = step; self.reason = reason; self.expiresAt = expiresAt
    }
    var expired: Bool { expiresAt <= Date() }
    var text: String { "Gaddi needs you on \(origin): \(reason)" }
}

/// Visibility follows authoritative pending snapshots, never notification delivery.
/// An unchanged poll cannot reopen the panel after the user closes it.
struct PendingApprovalVisibility {
    private var presented = Set<String>()
    private var reviewing = false
    mutating func opened(_ approvals: [Approval], preservingCurrentMode: Bool = false) {
        if !preservingCurrentMode { reviewing = !approvals.isEmpty }
    }
    mutating func shouldDismiss(_ approvals: [Approval], connected: Bool, busy: Bool, hasError: Bool) -> Bool {
        guard reviewing, connected, !busy, !hasError, approvals.isEmpty else { return false }
        reviewing = false
        return true
    }
    mutating func shouldPresent(_ approvals: [Approval], busy: Bool, now: Date = Date()) -> Bool {
        let pending = Set(approvals.filter { $0.expiresAt.map { $0 > now } ?? false }.map(\.id))
        presented.formIntersection(pending)
        guard !busy, !pending.subtracting(presented).isEmpty else { return false }
        presented = pending
        return true
    }
    mutating func acknowledge(_ approvals: [Approval]) {
        presented.formUnion(approvals.filter { !$0.expired }.map(\.id))
    }
}

/// The review window the user opens floats above other apps only until he moves on. Right
/// after a banner opens it macOS may hand activation back to the previous app, which must not
/// bury it; a click in another app, or switching apps after that moment, is his choice.
struct ReviewWindowFloat {
    static let handbackGrace: TimeInterval = 1.5
    private(set) var floating = false
    private var openedAt = Date.distantPast
    mutating func opened(at now: Date = Date()) { floating = true; openedAt = now }
    /// True when the window must drop to a normal level now.
    mutating func otherAppActivated(at now: Date = Date()) -> Bool {
        release(floating && now.timeIntervalSince(openedAt) >= Self.handbackGrace)
    }
    mutating func clickedInOtherApp() -> Bool { release(floating) }
    mutating func closed() { floating = false }
    private mutating func release(_ due: Bool) -> Bool {
        if due { floating = false }
        return due
    }
}

/// One serial work queue orders snapshots, events and user calls. Reconnects replace
/// the whole snapshot so an approval event lost during downtime cannot linger.
final class BrowserModel {
    let client = SocketClient()
    let queue = DispatchQueue(label: "gaddi.model")
    var onSnapshot: ((Snapshot) -> Void)?
    var onPending: ((Approval) -> Void)?
    var onOwnerNotice: ((OwnerNotice) -> Void)?
    var onEvent: ((String, JSONObject) -> Void)?
    var onConnection: ((Bool, String) -> Void)?
    private var snapshot = Snapshot()
    private var knownPending = Set<String>()
    private var knownNotices = Set<String>()
    private var refreshTimer: DispatchSourceTimer?

    func start() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 5, repeating: 5)
        timer.setEventHandler { [weak self] in self?.refresh() }
        refreshTimer = timer; timer.resume()
        client.subscribe(onConnected: { [weak self] in
            self?.queue.async { [weak self] in
                guard let self else { return }
                self.onConnection?(true, "Connected")
                self.refresh()
            }
        }, onEvent: { [weak self] event in
            self?.queue.async { [weak self] in self?.handle(event) }
        }, onDisconnected: { [weak self] message in
            self?.queue.async { [weak self] in self?.onConnection?(false, message) }
        })
    }
    func stop() { refreshTimer?.cancel(); refreshTimer = nil; client.stop() }
    func refresh() {
        do {
            let approvals = try client.call("approvals.list")
            guard let approvalRows = approvals["pending"] as? [JSONObject] else {
                throw AppError("Daemon returned an invalid approval list")
            }
            let remembered = try client.call("signin.remembered")
            guard let sites = remembered["sites"] as? [String] else {
                throw AppError("Daemon returned an invalid remembered sign-in list")
            }
            let sends = try client.call("sends.remembered")
            guard let rules = sends["rules"] as? [JSONObject] else {
                throw AppError("Daemon returned an invalid remembered send list")
            }
            let sendPermissions = rules.compactMap(SendPermission.init)
            guard sendPermissions.count == rules.count else { throw AppError("Daemon returned an invalid send permission") }
            let uploads = try client.call("uploads.remembered")
            guard let uploadSites = uploads["sites"] as? [String] else {
                throw AppError("Daemon returned an invalid remembered upload list")
            }
            var next = Snapshot()
            next.rememberedUploads = uploadSites.sorted()
            // A broker that does not know test zones is simply older; a malformed list is an error, because a zone
            // the user cannot see is authority he cannot end.
            do {
                let answer = try client.call("zones.list")
                guard let zoneSites = answer["sites"] as? [String] else { throw AppError("Daemon returned an invalid test zone list") }
                next.zones = zoneSites.sorted()
                // A broker without sandboxes sends no list; a malformed one is an error, like a malformed zone list.
                if let boxed = answer["sandbox"] {
                    guard let sandboxSites = boxed as? [String] else { throw AppError("Daemon returned an invalid sandbox list") }
                    next.sandbox = sandboxSites.sorted()
                }
            } catch {
                if !error.localizedDescription.contains("unknown method") { throw error }
            }
            next.rememberedSends = sendPermissions.sorted { ($0.site, $0.kind, $0.reason) < ($1.site, $1.kind, $1.reason) }
            next.rememberedSignins = sites.sorted()
            // Session grants arrive with the approvals. A broker without them is simply older; a malformed
            // list is an error, because a grant the user cannot see is authority he cannot end.
            if let rows = approvals["grants"] {
                guard let objects = rows as? [JSONObject] else { throw AppError("Daemon returned an invalid session grant list") }
                let parsed = objects.compactMap(SessionGrant.init)
                guard parsed.count == objects.count else { throw AppError("Daemon returned an invalid session grant") }
                next.grants = parsed.filter { !$0.expired }.sorted { ($0.expiresAt, $0.id) < ($1.expiresAt, $1.id) }
            }
            // OWNER-NEEDED: a broker that does not know owner notices is simply older; a malformed row is dropped,
            // because a notice only shows a tab and can never decide anything.
            do {
                let answer = try client.call("owner.notices")
                guard let rows = answer["notices"] as? [JSONObject] else { throw AppError("Daemon returned an invalid owner notice list") }
                next.ownerNotices = rows.compactMap(OwnerNotice.init).filter { !$0.expired }.sorted { $0.id < $1.id }
            } catch {
                if !error.localizedDescription.contains("unknown method") { throw error }
            }
            // Approving from the user's other device has its own status. A broker that does not know the call is
            // simply older, and nothing is on. Any other failure, and a malformed answer, is an error: a switch the
            // owner cannot see is authority he cannot end, so the panel must not guess "off".
            do {
                let answer = try client.call("remote.status")
                guard let status = RemoteStatus(answer) else { throw AppError("Daemon returned an invalid phone approval status") }
                next.remote = status
            } catch {
                if !error.localizedDescription.contains("unknown method") { throw error }
            }
            // KIND-SETTINGS: a broker without switches is simply older; a malformed answer is an error, because a switch
            // the user cannot see is authority the user cannot end.
            do {
                let answer = try client.call("kinds.get")
                guard let view = KindsView(answer) else { throw AppError("Daemon returned invalid settings for what agents may do without asking") }
                next.kinds = view
            } catch {
                if !error.localizedDescription.contains("unknown method") { throw error }
            }
            next.remoteApprovable = Set(approvalRows.filter { $0["status"] as? String == "pending" && $0["remote"] as? Bool == true }
                .compactMap { string($0["id"]) })
            // A request that was granted stays in the waiting list until its agent retries, so both lists are read.
            let answered = ((approvals["recent"] as? [JSONObject]) ?? []) + approvalRows
            next.remoteDecisions = Array(answered.compactMap(RemoteDecision.init).sorted { $0.at > $1.at }.prefix(10))
            // Granted records remain in the broker queue until consumed, but need no further human decision.
            next.approvals = approvalRows.filter { $0["status"] as? String == "pending" }.compactMap(Approval.init)
                .filter { !$0.expired }.sorted { $0.id < $1.id }
            snapshot = next
            onSnapshot?(next)
            for approval in next.approvals where !knownPending.contains(approval.id) {
                onPending?(approval)
            }
            knownPending = Set(next.approvals.map(\.id))
            for notice in next.ownerNotices where !knownNotices.contains(notice.id) { onOwnerNotice?(notice) }
            knownNotices = Set(next.ownerNotices.map(\.id))
        } catch { onConnection?(false, error.localizedDescription) }
    }
    private func handle(_ event: JSONObject) {
        guard let name = event["event"] as? String else { return }
        let data = event["data"] as? JSONObject ?? event
        onEvent?(name, data)
        switch name {
        case "approval.pending", "approval.resolved", "signin.remembered", "sends.remembered", "uploads.remembered", "grants.changed", "remote.changed", "zones.changed", "kinds.changed",
             "owner.needed", "owner.withdrawn":
            refresh()
        default: break
        }
    }
}

// The broker's one-per-incident note that it reopened Chrome or needs the user (daemon/chrome-heal.ts).
// Informational only: it carries no approval and the banner opens nothing but the panel.
func browserNotice(_ name: String, _ data: JSONObject) -> String? {
    guard name == "browser.notice", let text = data["text"] as? String else { return nil }
    let line = text.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
    return line.isEmpty ? nil : String(line.prefix(400))
}

// Launch requests select an existing approval only; they never authorize a decision.
func approvalRequestID(_ value: String) -> String? {
    guard !value.isEmpty, value.utf8.count <= 128,
          value.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }) else { return nil }
    return value
}
