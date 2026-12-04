// Now: what is waiting for the user. Waiting requests first (one tile each, grouped by the chat that asked), then
// "Gaddi needs you" notices, then what runs under a session grant. A card shows exactly what its signature binds: the
// heading, place and facts are drawn from the same Approval the decision signs (Approval.signingMessage).
import AppKit
import SwiftUI

/// One waiting request: who asks, what in plain words, where, what is at stake, when it expires, and the decision.
struct ApprovalTile: View {
    let approval: Approval
    let enabled: Bool
    /// The user's other device may also answer this one; the card then says so.
    var remote = false
    /// Makes the request's sites test zones and answers it, with one Touch ID.
    var zone: (() -> Void)? = nil
    /// Off when the group's header above already names the agent and chat.
    var showsWho = true
    let decide: (String) -> Void

    private var heading: String {
        let words = ApprovalWords.title(approval)
        return words.verb.prefix(1).uppercased() + words.verb.dropFirst() + " " + words.object
    }
    private var until: String {
        let count = approval.kind == "grant" ? ApprovalWords.grantParts(approval.detail).rules.count : 0
        let countText = count > 20 ? "\(count) rules, " : ""
        // The time to answer, never how long the approval would last: that is the "If you approve" line.
        return approval.expiresAt.map { "\(countText)decide by \(displayTime($0))" } ?? ""
    }
    /// GRANT-ORIGIN: a choice that lasts (a session grant, Always allow, a test zone) says the exact site it covers.
    private var lasting: Bool { approval.kind == "grant" || approval.canRemember || zone != nil && !approval.zoneSites.isEmpty }

    var body: some View {
        TileChrome(vertical: 12) {
            VStack(alignment: .leading, spacing: 0) {
                if showsWho {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Words(approval.who, size: 12, weight: .semibold, color: CF.machineText)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if !until.isEmpty { Words(until, size: 11.5, color: CF.quiet, lines: 1, figures: true) }
                    }
                    Words(heading, size: 14.5, weight: .semibold).padding(.top, 4)
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Words(heading, size: 14.5, weight: .semibold).frame(maxWidth: .infinity, alignment: .leading)
                        if !until.isEmpty { Words(until, size: 11.5, color: CF.quiet, lines: 1, figures: true) }
                    }
                }
                PlaceLine(place: ApprovalWords.place(approval)).padding(.top, 2)
                // KIND-CARD: paying, sending and account security carry the broker's one line of what is at stake.
                if let stake = approval.atStake {
                    Words(stake, size: 12, weight: .semibold, color: CF.humanText).padding(.top, 8)
                }
                VStack(alignment: .leading, spacing: 3) {
                    if let project = approval.project { Fact(label: "Project", value: project) }
                    if let why = approval.why { Fact(label: "Why", value: "“\(why)” (the agent’s words)") }
                    else { Fact(label: "Why", value: "the agent gave no reason", quiet: true) }
                    if approval.kind == "eval" { ScriptFact(label: "Script", value: approval.detail) }
                    if let allows = approval.allows { Fact(label: "If you approve", value: allows) }
                    if lasting && !approval.covers.isEmpty {
                        Fact(label: "Covers", value: approval.covers.joined(separator: ", "))
                        if let hint = approval.originHint { Words(hint, size: 12, color: CF.quiet) }
                    }
                }
                .padding(.top, 8)
                if let picture = ApprovalPictureView(approval) {
                    PictureTile(view: picture).padding(.top, 10)
                }
                Words(ApprovalWords.reason(approval.reason), size: 11.5, color: CF.quiet, help: approval.reason).padding(.top, 10)
                if remote { Words("Can also be approved from your phone.", size: 11.5, color: CF.machineText).padding(.top, 3) }
                choices.padding(.top, 10)
            }
        }
        .probe(ProbeTag(role: .tile, label: approval.id))
    }

    @ViewBuilder private var choices: some View {
        // KIND-CARD: the broker says whether this card may offer "Always allow <kind> on <site>"; the app only shows it.
        let always = approval.alwaysAllow
        VStack(alignment: .trailing, spacing: 4) {
            HStack(spacing: 6) {
                Spacer(minLength: 0)
                GButton("Deny", style: .plain, enabled: enabled) { decide("deny") }
                GButton(approval.canRemember || always != nil ? "Allow once" : "Approve with Touch ID", style: .filled,
                        symbol: "touchid", enabled: enabled) { decide("grant") }
            }
            // The lasting choice is drawn quieter than the one-off, so a habitual press never lands on it.
            if approval.canRemember {
                GButton(approval.kind == "upload" ? "Always allow uploads on this site" : "Always allow on this site", style: .quiet,
                        symbol: "touchid", enabled: enabled && approval.site != nil) { decide("remember") }
            }
            if let always {
                GButton(KindWords.alwaysAllow(always), style: .quiet, symbol: "touchid", enabled: enabled,
                        help: "Agents may do this on \(always.site) without asking from now on. You can remove it in Allowed.") { decide("remember") }
            }
            if let zone, !approval.zoneSites.isEmpty {
                // The exact site, never shortened: a zone on www.example.com is not one on example.com.
                let sites = approval.zoneSites.map(ApprovalWords.site)
                GButton("Test zone: always allow on \(sites.count == 1 ? sites[0] : "these \(sites.count) sites")", style: .quiet,
                        symbol: "checkmark.shield", enabled: enabled,
                        help: "Sign-in, uploads, posts, deletes and account or security changes on \(sites.joined(separator: ", ")) run without asking, for every agent, until you remove it. Payments and sending messages still ask.") { zone() }
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// Where an action happens: the site's host in ink, semibold, and the rest (the path, where a click leads) quiet.
struct PlaceLine: View {
    let place: String
    var body: some View {
        let parts = ApprovalWords.placeParts(place)
        let lead = Text(parts.lead).font(CF.face(12)).foregroundStyle(CF.quiet)
        let host = Text(parts.host).font(CF.face(12, .semibold)).foregroundStyle(CF.ink)
        let rest = Text(parts.rest).font(CF.face(12)).foregroundStyle(CF.quiet)
        Text("\(lead)\(host)\(rest)")
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
            .probe(ProbeTag(role: .text, label: place, font: CF.nsFace(12), styled: {
                let text = NSMutableAttributedString(string: parts.lead, attributes: [.font: CF.nsFace(12)])
                text.append(NSAttributedString(string: parts.host, attributes: [.font: CF.nsFace(12, .semibold)]))
                text.append(NSAttributedString(string: parts.rest, attributes: [.font: CF.nsFace(12)]))
                return text
            }()))
    }
}

/// The waiting requests, grouped by the chat that asked, biggest group first. A group of two or more can be answered
/// as a whole with one Touch ID; only the tier a grant could cover is approved in bulk.
struct WaitingList: View {
    let approvals: [Approval]
    let enabled: Bool
    var remote: Set<String> = []
    let actions: GaddiActions

    var body: some View {
        let groups = Dictionary(grouping: approvals, by: \.who).sorted { ($1.value.count, $0.key) < ($0.value.count, $1.key) }
        VStack(alignment: .leading, spacing: Metrics.gap) {
            if approvals.isEmpty {
                Words("Nothing is waiting for you. Actions that need your approval appear here.", size: 13, color: CF.quiet)
                    .padding(.horizontal, 8).padding(.vertical, 14)
            }
            ForEach(groups, id: \.key) { group in
                let live = group.value.filter { !$0.expired }
                let bulk = live.filter { $0.kind == "grant" || !$0.zoneSites.isEmpty }
                if groups.count > 1 || live.count > 1 {
                    HStack(spacing: 6) {
                        Words("\(group.key) · \(group.value.count) waiting", size: 12, weight: .semibold, color: CF.quiet)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if live.count > 1 { GButton("Deny all", style: .plain, enabled: enabled) { actions.decideAll(live, "deny") } }
                        if bulk.count > 1 {
                            GButton(bulk.count == live.count ? "Approve all \(bulk.count)" : "Approve \(bulk.count) posts, deletes and uploads",
                                    style: .filled, symbol: "touchid", enabled: enabled) { actions.decideAll(bulk, "grant") }
                        }
                    }
                    .padding(.horizontal, 4).padding(.top, 6)
                }
                ForEach(group.value, id: \.id) { approval in
                    ApprovalTile(approval: approval, enabled: enabled && !approval.expired, remote: remote.contains(approval.id),
                                 zone: { actions.zone(approval) }, showsWho: !(groups.count > 1 || live.count > 1)) { actions.decide(approval, $0) }
                        .transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: 6)), removal: .opacity))
                }
            }
        }
    }
}

/// OWNER-NEEDED: a sign-in step only the user can do. Information, never a decision: the button only shows the tab.
struct NoticeTile: View {
    let notice: OwnerNotice
    let show: () -> Void
    /// OWNER-DONE: ends the notice and hands the tab back to the agent. Not consent: it approves nothing.
    let done: () -> Void
    var body: some View {
        TileChrome {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Circle().fill(CF.human).frame(width: 6, height: 6).accessibilityHidden(true)
                    Words(notice.text, size: 12.5, weight: .medium)
                }
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    GButton("Show the tab", style: .plain, action: show)
                    GButton("Done", style: .plain, action: done)
                }
            }
        }
    }
}

/// What runs without asking under a session grant. Ending one only removes authority, so it asks for no Touch ID.
struct GrantTile: View {
    let grant: SessionGrant
    let enabled: Bool
    let end: () -> Void
    var body: some View {
        TileChrome {
            // Drawn from SessionGrant.summary, the one text of what the grant waives: who and until when, each rule,
            // the agent's own words, and who approved it when it was the phone.
            let lines = grant.summary.components(separatedBy: "\n")
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Words(lines[0], size: 12.5, weight: .semibold, figures: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    GButton("End now", style: .plain, enabled: enabled, action: end)
                }
                ForEach(Array(lines.dropFirst().enumerated()), id: \.offset) { _, line in
                    Words(line, size: line.hasPrefix("Described") ? 11.5 : 12,
                          color: line == "Approved from your phone" ? CF.machineText : line.hasPrefix("Described") ? CF.quiet : CF.ink)
                }
            }
        }
    }
}

struct NowTab: View {
    @ObservedObject var state: GaddiState
    var wide = false

    private var waiting: some View {
        let shown = state.displayed
        return VStack(alignment: .leading, spacing: Metrics.gap) {
            if state.requestedID != nil && shown.isEmpty {
                Words("This request is no longer waiting. It was answered or it expired.", size: 13, color: CF.quiet)
                    .padding(.horizontal, 8).padding(.vertical, 10)
            }
            if state.requestedID != nil && state.snapshot.approvals.count > shown.count {
                GButton("Show all \(state.snapshot.approvals.count) waiting", style: .quiet) { withAnimation(CF.animation) { state.requestedID = nil } }
            }
            if !shown.isEmpty || (state.snapshot.approvals.isEmpty && state.requestedID == nil) {
                WaitingList(approvals: shown, enabled: state.canDecide, remote: state.snapshot.remoteApprovable, actions: state.actions)
            }
        }
    }

    @ViewBuilder private var standing: some View {
        if !state.snapshot.ownerNotices.isEmpty {
            SectionTitle(text: "Gaddi needs you")
            ForEach(state.snapshot.ownerNotices, id: \.id) { notice in
                NoticeTile(notice: notice, show: { state.actions.showNotice(notice) }, done: { state.actions.doneNotice(notice) })
            }
        }
        if !state.snapshot.grants.isEmpty {
            SectionTitle(text: "Running without asking", trailing: "until the time shown")
            ForEach(state.snapshot.grants, id: \.id) { grant in
                GrantTile(grant: grant, enabled: state.canRemove) { state.actions.endGrant(grant) }
            }
        }
    }

    var body: some View {
        if wide {
            HStack(alignment: .top, spacing: 12) {
                // Cards keep a reading measure (about 90 characters) however wide the window grows.
                VStack(alignment: .leading, spacing: Metrics.gap) { waiting }.frame(maxWidth: 620, alignment: .topLeading)
                VStack(alignment: .leading, spacing: Metrics.gap) {
                    standing
                    if state.snapshot.ownerNotices.isEmpty && state.snapshot.grants.isEmpty {
                        SectionTitle(text: "Running without asking")
                        Words("No session grants. An agent can ask for one at the start of a chat.", size: 12, color: CF.quiet).padding(.horizontal, 4)
                    }
                }
                .frame(minWidth: 280, maxWidth: 420, alignment: .topLeading)
            }
            .frame(maxWidth: .infinity, alignment: .top)
        } else {
            VStack(alignment: .leading, spacing: Metrics.gap) { waiting; standing }
        }
    }
}
