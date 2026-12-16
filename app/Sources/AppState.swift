// What both surfaces show, in one object: the menu bar panel and the window host the same view tree over it, so a
// change made in one is the other's at once. The host (AppController) feeds it the broker's snapshots and performs
// what it asks for through `actions`; nothing in here talks to the broker or signs.
import AppKit
import SwiftUI

enum GaddiTab: String, CaseIterable, Identifiable {
    case now, allowed, sites, more
    var id: String { rawValue }
    var title: String {
        switch self { case .now: return "Now"; case .allowed: return "Allowed"; case .sites: return "Sites"; case .more: return "More" }
    }
    var symbol: String {
        switch self { case .now: return "hand.raised"; case .allowed: return "switch.2"; case .sites: return "globe"; case .more: return "ellipsis" }
    }
}

enum Surface: Hashable { case panel, window }

/// What the host does when the user asks for something. Each is one existing broker call, signed where it was before.
struct GaddiActions {
    var decide: (Approval, String) -> Void = { _, _ in }
    var decideAll: ([Approval], String) -> Void = { _, _ in }
    var zone: (Approval) -> Void = { _ in }
    var endGrant: (SessionGrant) -> Void = { _ in }
    var showNotice: (OwnerNotice) -> Void = { _ in }
    /// OWNER-DONE: the user says they have finished on that tab; the waiting agent looks again.
    var doneNotice: (OwnerNotice) -> Void = { _ in }
    var revokeSignin: (String) -> Void = { _ in }
    var revokeUpload: (String) -> Void = { _ in }
    var revokeSend: (SendPermission) -> Void = { _ in }
    var removeZone: (String) -> Void = { _ in }
    var endSandbox: (String) -> Void = { _ in }
    var remoteOn: () -> Void = {}
    var remoteOff: () -> Void = {}
    /// STAGED: a tightening to send now, unsigned.
    var tighten: (KindsDraft) -> Void = { _ in }
    /// STAGED: the Save bar's button. The host authenticates once and signs everything staged.
    var save: () -> Void = {}
    var openWindow: () -> Void = {}
    var closeSurface: () -> Void = {}
    var quit: () -> Void = {}
}

final class GaddiState: ObservableObject {
    @Published var snapshot = Snapshot()
    @Published var connected = false
    @Published var connectionText = "Connecting to Gaddi…"
    @Published var keyReady = false
    @Published var busy = false
    @Published var errorText: String?
    /// A launch, notification or `gaddi approve <id>` selected one request.
    @Published var requestedID: String?
    /// HOLD-QUIET: the request the window was opened for (a banner, `gaddi approve <id>`). Opening it turns the window
    /// to Now once; every later render with the same request leaves the tab and the list the user chose since.
    private var windowRequest: String?
    func request(_ id: String?) {
        guard windowRequest != id else { return } /* REQUEST_TAB_TEST_POINT */
        windowRequest = id; requestedID = id
        if id != nil { tabs[.window] = .now }
    }
    /// HOLD-QUIET: each surface keeps its own tab, so a hold arriving never switches the one the user is in.
    @Published var tabs: [Surface: GaddiTab] = [.panel: .now, .window: .now]
    /// Both surfaces at once: renders and checks set this; the app sets one surface's tab at a time.
    var tab: GaddiTab {
        get { tabs[.window] ?? .now }
        set { tabs = [.panel: newValue, .window: newValue] }
    }
    func tab(_ surface: Surface) -> GaddiTab { tabs[surface] ?? .now }
    /// Kind tiles opened to their sites.
    @Published var expanded: Set<String> = []
    @Published var staged = Staged()
    @Published var saveError: String?
    /// STAGED-STALE: tightenings sent and not yet back with the broker's new view. Save waits for them.
    @Published var tightening = 0
    /// The Save bar's list of changes, open (it folds after three).
    @Published var saveListOpen = false
    /// The broker's last note about Chrome (it reopened it, or needs the user), and whether the extension is connected.
    @Published var chromeNote: String?
    @Published var extensionConnected: Bool?
    @Published var drag: GroupDrag?
    @Published var orders: [String: [String]] = [:]
    var store = OrderStore(defaults: nil)
    /// What each group's layout last measured, so a drag knows the tiles' heights.
    private var heightProbes: [String: HeightsProbe] = [:]
    func heightProbe(_ group: String) -> HeightsProbe {
        if let probe = heightProbes[group] { return probe }
        let probe = HeightsProbe(); heightProbes[group] = probe
        return probe
    }
    var actions = GaddiActions()
    let version: String

    init(version: String = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "development build") {
        self.version = version
    }

    // ------------------------------------------------------------ derived
    var canDecide: Bool { connected && keyReady && !busy }
    var canRemove: Bool { connected && !busy }
    var canStage: Bool { connected && !busy }
    /// STAGED-STALE: Save signs the view on screen, so it waits while a removal is on its way to the broker.
    var canSave: Bool { canDecide && tightening == 0 }
    var kinds: KindsView? { snapshot.kinds }
    var draft: KindsDraft? { kinds.map { KindsDraft(base: $0, edits: staged.kinds) } }
    /// The requests shown on Now: the one asked for, or all of them.
    var displayed: [Approval] {
        requestedID.map { id in snapshot.approvals.filter { $0.id == id } } ?? snapshot.approvals
    }
    /// One line for the connection or the signing key when either is wrong.
    var trouble: String? {
        if !connected { return "Not connected to Gaddi. Decisions wait until it is back." }
        if !keyReady { return "Touch ID approval is unavailable. Quit and reopen Gaddi to retry." }
        return nil
    }

    /// MOTION: a card arriving or leaving moves (the tiles' transitions run only inside an animated change); any other
    /// refresh does not. None with Reduce Motion (CF.animation is nil then).
    static func cardMotion(from old: Snapshot, to next: Snapshot) -> Animation? {
        old.approvals.map(\.id) == next.approvals.map(\.id) ? nil : CF.animation
    }
    func update(_ next: Snapshot) {
        let motion = Self.cardMotion(from: snapshot, to: next)
        if let motion { withAnimation(motion) { snapshot = next } } else { snapshot = next }
        Staging.prune(&staged, base: next.kinds, zones: next.zones, sandbox: next.sandbox)
    }

    func choose(_ tab: GaddiTab, on surface: Surface) {
        guard tab != self.tab(surface) else { return }
        withAnimation(CF.animation) { tabs[surface] = tab }
    }
    /// HOLD-QUIET: the user opened a surface (the status item, Open Gaddi, a banner): it shows Now when something waits.
    func opened(_ surface: Surface) {
        if !snapshot.approvals.isEmpty { tabs[surface] = .now }
    }
    /// HOLD-QUIET: the window is shown, for a hold (without the keyboard) or because the user opened it. Only a window
    /// that was not on screen turns to Now; an open window and the panel keep their tab and whatever is typed in them (the Now tab's
    /// badge counts the hold).
    func windowShown(wasVisible: Bool) {
        if !wasVisible && !snapshot.approvals.isEmpty { tabs[.window] = .now }
    }

    func toggleOpen(_ kind: String) {
        withAnimation(CF.animation) { if expanded.contains(kind) { expanded.remove(kind) } else { expanded.insert(kind) } }
    }

    // ------------------------------------------------------------ STAGED
    private func apply(_ outcome: StageOutcome) {
        saveError = nil
        switch outcome {
        case .none, .staged: break
        case .tighten(let draft): actions.tighten(draft)
        case .removeZone(let site): actions.removeZone(site)
        case .endSandbox(let site): actions.endSandbox(site)
        }
    }
    /// A switch: on is staged for Save; off goes now (or takes back what was staged).
    func setSwitch(_ kind: String, on: Bool) {
        guard canStage else { return }
        var next = staged
        let outcome = withAnimation(CF.animation) { () -> StageOutcome in
            let result = Staging.setSwitch(kind, on: on, base: kinds, staged: &next)
            staged = next
            return result
        }
        apply(outcome)
    }
    func addSite(_ raw: String, to kind: String) {
        guard canStage else { return }
        var next = staged
        let outcome = Staging.addSite(raw, to: kind, base: kinds, staged: &next)
        withAnimation(CF.animation) { staged = next }
        if outcome == .none, Staging.siteOrigin(raw) == nil { saveError = "“\(raw)” is not a whole https site, such as shop.example.com." }
        else { apply(outcome) }
    }
    /// Remove a site from a switch: a remembered upload or sign-in site with its own signed revoke, a switch's own site now.
    func removeSite(_ site: String, from entry: KindSwitch) {
        switch entry.sitesFrom {
        // A remembered site's revoke is signed: like its Remove button, it waits for the connection and the key.
        case "uploads.remember": if canDecide { actions.revokeUpload(site) }
        case "signin.remember": if canDecide { actions.revokeSignin(site) }
        default:
            guard canRemove else { return }
            var next = staged
            let outcome = Staging.removeSite(site, from: entry.kind, base: kinds, staged: &next)
            withAnimation(CF.animation) { staged = next }
            apply(outcome)
        }
    }
    func addZone(_ raw: String) {
        guard canStage else { return }
        var next = staged
        let outcome = Staging.addZone(raw, zones: snapshot.zones, staged: &next)
        withAnimation(CF.animation) { staged = next }
        if outcome == .none, Staging.siteOrigin(raw) == nil { saveError = "“\(raw)” is not a whole https site, such as staging.example.com." }
        else { apply(outcome) }
    }
    func removeZone(_ site: String) {
        guard canRemove else { return }
        var next = staged
        let outcome = Staging.removeZone(site, staged: &next)
        withAnimation(CF.animation) { staged = next }
        apply(outcome)
    }
    func setSandbox(_ site: String, on: Bool) {
        guard canStage else { return }
        var next = staged
        let outcome = Staging.setSandbox(site, on: on, zones: snapshot.zones, sandbox: snapshot.sandbox, staged: &next)
        withAnimation(CF.animation) { staged = next }
        apply(outcome)
    }
    /// A site dropped on a switch's tile or on Test zones: staged like any other loosening.
    /// Invariant (STAGED-DROP): only Gaddi's own drag payload (`gaddi-site:` and an exact site) is accepted; text or a
    /// link dragged in from another app stages nothing.
    @discardableResult
    func drop(_ payload: String, on target: Staging.Target) -> Bool {
        guard payload.hasPrefix(Self.dragPrefix) else { return false }
        return stage(String(payload.dropFirst(Self.dragPrefix.count)), on: target)
    }
    /// The non-drag way to what a drop does (a tile's menu): the same staging.
    @discardableResult
    func stage(_ raw: String, on target: Staging.Target) -> Bool {
        guard canStage, let site = Staging.siteOrigin(raw) else { return false }
        var next = staged
        let outcome = Staging.drop(site, on: target, base: kinds, zones: snapshot.zones, staged: &next)
        withAnimation(CF.animation) { staged = next }
        apply(outcome)
        return outcome == .staged
    }
    static let dragPrefix = "gaddi-site:"
    /// TAKE-BACK: "Ask for everything again" asks once before it acts.
    @Published var confirmTakeBack = false
    /// TAKE-BACK: every one of the six switches off, at once, with no Touch ID (it only takes authority away). Nothing
    /// else changes: a switch's sites, remembered sends, test zones and sandboxes stay. A switch staged on is taken back.
    func askForEverything() {
        confirmTakeBack = false
        guard canRemove, let base = kinds else { return }
        withAnimation(CF.animation) { staged.kinds.modes = [:] }
        var edits = KindsEdits()
        for entry in base.switches where entry.mode == "allow" { edits.modes[entry.kind] = "ask" }
        guard !edits.modes.isEmpty else { return }
        actions.tighten(KindsDraft(base: base, edits: edits))
    }
    func discard() { withAnimation(CF.animation) { staged = Staged(); saveError = nil; saveListOpen = false } }

    // ------------------------------------------------------------ order
    func ordered(_ group: String, _ ids: [String]) -> [String] {
        OrderStore.merged(saved: orders[group] ?? store.saved(group), available: ids)
    }
    func commitOrder(_ group: String, _ ids: [String]) {
        orders[group] = ids
        store.save(group, ids)
    }
    func moveTile(group: String, ids: [String], index: Int, by step: Int) {
        let target = index + step
        guard drag == nil, ids.indices.contains(index), ids.indices.contains(target) else { return }
        var next = ids
        next.swapAt(index, target)
        withAnimation(CF.settle) { commitOrder(group, next) }
    }
    func settleDrag(toSlot slot: Int, commit: Bool) {
        guard var drag, !drag.settling else { return }
        let order = Array(drag.ids.indices)
        drag.settling = true
        drag.top = BlockMotion.stop(order: order, dragged: drag.index, slot: slot, heights: drag.heights, gap: Metrics.gap)
        withAnimation(CF.settle) { self.drag = drag }
        DispatchQueue.main.asyncAfter(deadline: .now() + (CF.reducedMotion ? 0.15 : 0.2) + 0.03) { [weak self] in
            guard let self, let current = self.drag, current.group == drag.group else { return }
            var transaction = Transaction(animation: nil)
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                if commit, slot != current.index {
                    self.commitOrder(current.group, BlockMotion.order(order, moving: current.index, to: slot).map { current.ids[$0] })
                }
                self.drag = nil
            }
        }
    }
    /// Escape or the surface closing while a tile is carried: back where it began, nothing written.
    func cancelDrag() {
        guard let drag, !drag.settling else { return }
        settleDrag(toSlot: drag.index, commit: false)
    }
}
