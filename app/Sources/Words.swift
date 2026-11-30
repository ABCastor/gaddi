// The words of the app: what the broker holds, in plain English. Foundation only, so the primitive checks
// (app/Tests/main.swift) compile it without any view code. Moved here from the old ApprovalCard.swift unchanged,
// except the switch names and lines, which follow the redesigned Allowed tab.
import Foundation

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
    /// A place line split for the card: what comes before the host ("on ", "to ", a scheme), the host with its port,
    /// and the rest (a path, "which leads to …"). Places with no single host (a grant's rules, "in Chrome") are all lead.
    static func placeParts(_ place: String) -> (lead: String, host: String, rest: String) {
        guard place.hasPrefix("on ") || place.hasPrefix("to "), !place.contains("\n") else { return (place, "", "") }
        var lead = String(place.prefix(3)), body = Substring(place.dropFirst(3))
        if let scheme = body.range(of: "://"), !body[..<scheme.lowerBound].contains(where: { $0 == " " || $0 == "/" }) {
            lead += body[..<scheme.upperBound]; body = body[scheme.upperBound...]
        }
        let end = body.firstIndex(where: { $0 == "/" || $0 == "," || $0 == " " }) ?? body.endIndex
        guard end > body.startIndex else { return (place, "", "") }
        return (lead, String(body[..<end]), String(body[end...]))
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


extension SessionGrant {
    /// What the panel shows for one active grant: who, until when, what is waived, and the agent's own words.
    var summary: String {
        var lines = ["\(caller) · until \(displayTime(expiresAt))"] + rules.map(ApprovalWords.rule)
        if let label { lines.append("Described by the agent as: “\(label)”") }
        if approver == "remote" { lines.append("Approved from your phone") }
        return lines.joined(separator: "\n")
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


/// KIND-SETTINGS: plain words for the switches and the kinds that always ask, for a reader who is not a programmer.
/// Every tile keeps one sentence of what it covers and what can go wrong: shortened, never without its risk.
enum KindWords {
    /// The Allowed tab's groups, in their default order. The last group has locks, not switches.
    static let everyday = ["script", "checkout", "signin", "upload"]
    static let seenByOthers = ["post", "delete"]
    static let alwaysAsk = ["money", "send", "account", "extension", "custom"]
    /// The tile's name.
    static func name(_ kind: String) -> String {
        switch kind {
        case "script": return "Page scripts"
        case "checkout": return "Cart and checkout"
        case "upload": return "File uploads"
        case "delete": return "Deleting"
        case "post": return "Posting and publishing"
        case "signin": return "Sign-ins"
        case "money": return "Paying"
        case "send": return "Sending messages"
        case "account": return "Account and security"
        case "extension": return "Chrome extensions"
        case "custom": return "Your own rules"
        default: return kind.prefix(1).uppercased() + kind.dropFirst()
        }
    }
    /// What "Always allow … on <site>", a site's flags and the Touch ID sheet name it as.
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
    /// One sentence: what it covers, and what can go wrong. The scripts line carries the honest limit of the script guard.
    static func line(_ kind: String) -> String {
        switch kind {
        case "script": return "Small programs an agent runs on a page to click or fill in. Gaddi stops an allowed script from pressing what it would ask you about, but one written to hide what it does can get past that; payment and account pages still ask."
        case "checkout": return "Filling and changing a cart and going to the checkout. Paying still asks; an agent could fill a cart you did not want."
        case "upload": return "Sending a file from this Mac to a site. The wrong file could end up there; keys and other protected files are always refused."
        case "delete": return "Deleting or removing things on a site. What is deleted may not come back."
        case "post": return "Posting, publishing or sharing on a site. Other people may see it before you do."
        case "signin": return "Signing in with a login saved in 1Password. The agent then acts as you on that site."
        case "money": return "Payments, purchases, orders and transfers. Asks every time, except on a test zone you made a sandbox."
        case "send": return "Messages and emails sent as you. Asks every time, except a send you chose to always allow on a site."
        case "account": return "Passwords, security pages and account settings. Asks every time, except in a test zone."
        case "extension": return "Installing, turning off or removing Chrome extensions. Asks every time."
        case "custom": return "Addresses and words you protected yourself. Asks every time."
        default: return "Asks you unless you allow it."
        }
    }
    /// What can go wrong when a switch's kind runs without asking, in one short sentence. It is part of the words the
    /// Save bar and the Touch ID sheet use, so the risk is in front of the user at the moment of signing.
    static func risk(_ kind: String) -> String {
        switch kind {
        case "script": return "A script written to hide what it does can get past Gaddi's checks."
        case "checkout": return "An agent could fill a cart you did not want."
        case "upload": return "The wrong file could end up there."
        case "delete": return "What is deleted may not come back."
        case "post": return "Other people may see it before you do."
        case "signin": return "The agent then acts as you on that site."
        default: return ""
        }
    }
    /// The flag beside a name: how often it asked in the last seven days.
    static func asked(_ count: Int) -> String? {
        count == 0 ? nil : count == 1 ? "asked once this week" : "asked \(count)× this week"
    }
    static func sites(_ count: Int) -> String { count == 1 ? "1 site" : "\(count) sites" }
    /// Where a switch's sites come from when the app cannot add to them: the card's own Always allow.
    static func sitesNote(_ kind: String) -> String {
        kind == "upload" ? "Sites are added from an upload card's Always allow. Removing one asks for Touch ID."
            : "Sites are added from a sign-in card's Always allow. Removing one asks for Touch ID."
    }
    /// The card's lasting choice, with the exact site; a site too long for one button says "this site" (its tooltip names it).
    static func alwaysAllow(_ always: AlwaysKind) -> String {
        let site = ApprovalWords.site(always.site)
        return site.count <= 32 ? "Always allow \(short(always.kind)) on \(site)" : "Always allow \(short(always.kind)) on this site"
    }
}
