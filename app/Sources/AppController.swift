import AppKit
import SwiftUI
import UserNotifications
import LocalAuthentication

/// The AppKit shell around the one view tree (GaddiView): the status item and its panel, the window, notifications,
/// and every broker call the views ask for. What is signed, and when, is unchanged from the old app: each decision,
/// zone, sandbox, phone and revoke is signed here exactly as before; the switches' Save signs through Committer.
final class AppController: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate, NSWindowDelegate {
    private let model = BrowserModel()
    private let keys = SigningKey()
    private let state = GaddiState()
    private var statusItem: NSStatusItem!
    private var snapshot = Snapshot()
    private var connected = false
    private var busy = false
    private var keyReady = false
    private var errorText: String?
    private var connectionText = "Connecting to daemon…"
    /// The window (the review a request opens), and the menu bar panel. Both host GaddiView over `state`.
    private var approvalsPanel: GaddiWindow?
    private var menuPanel: MenuPanel?
    private var alerting = false
    private var reviewFloat = ReviewWindowFloat()
    private var otherAppClicks: Any?
    private var timer: Timer?
    private var requestedID: String?
    private var launchRequestID: String?
    /// The user clicked a banner: whatever is waiting opens, even if that one request has gone since.
    private var ownerAsked = false
    private var visibility = PendingApprovalVisibility()
    static let approvalNotification = Notification.Name("com.abcastor.gaddi.show-approval")

    init(approvalID: String? = nil) { launchRequestID = approvalID; super.init() }

    @objc private func requestedApproval(_ notification: Notification) {
        guard let raw = notification.userInfo?["id"] as? String, let id = approvalRequestID(raw) else { return }
        requestApproval(id)
    }
    private func requestApproval(_ id: String) {
        launchRequestID = id
        model.queue.async { [weak self] in self?.model.refresh() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        NSApp.mainMenu = AppMenu.build()
        DistributedNotificationCenter.default().addObserver(self, selector: #selector(requestedApproval(_:)),
            name: Self.approvalNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(otherAppActivated(_:)),
            name: NSWorkspace.didActivateApplicationNotification, object: nil)
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.image = StatusMark.image()
        statusItem.button?.imagePosition = .imageLeading
        statusItem.button?.toolTip = "Gaddi"
        // A click on the item opens the panel (not an NSMenu): it toggles, as a menu would.
        statusItem.button?.target = self
        statusItem.button?.action = #selector(togglePanel)
        statusItem.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        state.store = OrderStore(defaults: .standard)
        state.actions = actions()
        let notifications = UNUserNotificationCenter.current()
        notifications.delegate = self
        // OWNER-DONE: a "Gaddi needs you" banner offers Done next to its click (which shows the tab).
        notifications.setNotificationCategories([UNNotificationCategory(identifier: Self.ownerCategory,
            actions: [UNNotificationAction(identifier: Self.ownerDoneAction, title: "Done", options: [])], intentIdentifiers: [], options: [])])
        notifications.requestAuthorization(options: [.alert, .sound]) { _, error in
            if let error { diagnostic("Notifications unavailable: \(error.localizedDescription)") }
        }
        model.onConnection = { [weak self] connected, message in
            DispatchQueue.main.async {
                guard let self else { return }
                self.connected = connected; self.connectionText = message
                self.render()
            }
        }
        model.onSnapshot = { [weak self] snapshot in
            DispatchQueue.main.async {
                guard let self else { return }
                let resolved = Set(self.snapshot.approvals.map(\.id)).subtracting(snapshot.approvals.map(\.id))
                // One banner per agent: it goes when that agent has nothing left waiting.
                let quiet = Set(self.snapshot.approvals.map(\.who)).subtracting(snapshot.approvals.map(\.who)).map(Self.bannerID)
                // OWNER-NEEDED: a notice the broker withdrew (signed in, tab closed, session ended, expired) leaves the screen.
                let ended = Set(self.snapshot.ownerNotices.map(\.id)).subtracting(snapshot.ownerNotices.map(\.id)).map(Self.ownerBannerID)
                let notifications = UNUserNotificationCenter.current()
                notifications.removeDeliveredNotifications(withIdentifiers: Array(resolved) + quiet + ended)
                notifications.removePendingNotificationRequests(withIdentifiers: Array(resolved) + quiet + ended)
                self.snapshot = snapshot; self.connected = true; self.connectionText = "Connected"
                self.render()
                self.presentPendingApprovals()
                self.readExtension()
            }
        }
        model.onPending = { [weak self] approval in
            DispatchQueue.main.async { self?.notify(approval) }
        }
        model.onOwnerNotice = { [weak self] notice in
            DispatchQueue.main.async { self?.notifyOwner(notice) }
        }
        model.onEvent = { [weak self] name, data in
            guard let text = browserNotice(name, data) else { return }
            DispatchQueue.main.async { self?.state.chromeNote = text; self?.notifyBrowser(text) }
        }
        model.start()
        DispatchQueue(label: "gaddi.key-setup").async { [weak self] in
            guard let self else { return }
            do {
                try self.keys.exportPublicKey()
                DispatchQueue.main.async { self.keyReady = true; self.render() }
            } catch {
                DispatchQueue.main.async { self.showError("Approver key unavailable", error: error) }
            }
        }
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            guard let self else { return }
            if self.snapshot.approvals.contains(where: \.expired) {
                let expired = self.snapshot.approvals.filter(\.expired).map(\.id)
                let callers = Set(self.snapshot.approvals.map(\.who))
                self.snapshot.approvals.removeAll(where: \.expired)
                let quiet = callers.subtracting(self.snapshot.approvals.map(\.who)).map(Self.bannerID)
                let notifications = UNUserNotificationCenter.current()
                notifications.removeDeliveredNotifications(withIdentifiers: expired + quiet)
                notifications.removePendingNotificationRequests(withIdentifiers: expired + quiet)
                self.render()
                self.presentPendingApprovals()
            }
            // The broker ends a grant at its time and says so, but a lost event must not leave one on screen.
            if self.snapshot.grants.contains(where: \.expired) {
                self.snapshot.grants.removeAll(where: \.expired)
                self.render()
            }
        }
        render()
    }
    func applicationWillTerminate(_ notification: Notification) { timer?.invalidate(); model.stop() }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// Pushes what the controller knows into the shared state; SwiftUI redraws only what changed, so a poll never
    /// resets the reader's scroll, an open tile or a field being typed in.
    private func render() {
        if state.snapshot != snapshot { state.update(snapshot) }
        if state.connected != connected { state.connected = connected }
        if state.connectionText != connectionText { state.connectionText = connectionText }
        if state.keyReady != keyReady { state.keyReady = keyReady }
        if state.busy != busy { state.busy = busy }
        if state.errorText != errorText { state.errorText = errorText }
        statusItem.button?.title = snapshot.approvals.isEmpty ? "" : " \(snapshot.approvals.count)"
        statusItem.button?.setAccessibilityLabel(snapshot.approvals.isEmpty ? "Gaddi" : "Gaddi, \(snapshot.approvals.count) waiting")
        if approvalsPanel != nil { renderApprovals() }
    }
    @objc private func quit() { NSApp.terminate(nil) }
    private func presentPendingApprovals() {
        guard connected else { return }
        if visibility.shouldDismiss(snapshot.approvals, connected: connected, busy: busy, hasError: errorText != nil) {
            requestedID = nil
            approvalsPanel?.orderOut(nil)
        }
        if let id = requestedID, !snapshot.approvals.contains(where: { $0.id == id && !$0.expired }) {
            requestedID = nil
            renderApprovals()
        }
        // A launch or notification ID is just a selection hint. Only the broker's
        // current, unexpired pending list may open the selected request.
        if let id = launchRequestID, !busy {
            launchRequestID = nil
            if ownerAsked {
                // A banner stands for everything its agent has waiting, so the review opens on the whole list.
                ownerAsked = false; requestedID = nil
                visibility.acknowledge(snapshot.approvals)
                openApprovals()
                return
            }
            if snapshot.approvals.contains(where: { $0.id == id && !$0.expired }) {
                requestedID = id
                visibility.acknowledge(snapshot.approvals)
                openApprovals()
                return
            }
        }
        if visibility.shouldPresent(snapshot.approvals, busy: busy) {
            requestedID = nil
            showApprovals()
        }
    }
    @objc private func openApprovals() {
        visibility.opened(snapshot.approvals)
        showApprovals()
        // A user-opened window (panel, banner, Dock, Spotlight, `gaddi approve`) is a real app window: Gaddi becomes a
        // regular app with a Dock icon and a main menu, and the window stays above his other windows until he moves
        // on, so the activation that macOS hands back to the previous app cannot bury it.
        NSApp.setActivationPolicy(.regular)
        approvalsPanel?.level = .floating
        approvalsPanel?.makeKeyAndOrderFront(nil); NSApp.activate()
        reviewFloat.opened()
        // Global monitors see only other apps' events: a click there means he chose that app.
        otherAppClicks = otherAppClicks ?? NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in
            guard let self, self.reviewFloat.clickedInOtherApp() else { return }
            self.stopFloating()
        }
    }
    @objc private func otherAppActivated(_ notification: Notification) {
        let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
        guard app?.processIdentifier != ProcessInfo.processInfo.processIdentifier, reviewFloat.otherAppActivated() else { return }
        stopFloating()
    }
    private func stopFloating() {
        approvalsPanel?.level = .normal
        if let monitor = otherAppClicks { NSEvent.removeMonitor(monitor); otherAppClicks = nil }
    }
    func windowWillClose(_ notification: Notification) {
        guard (notification.object as? NSWindow) === approvalsPanel else { return }
        reviewFloat.closed(); stopFloating()
        // The last window closed: menu bar only again.
        NSApp.setActivationPolicy(.accessory)
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openApprovals(); return false
    }
    private func showApprovals() {
        visibility.opened(snapshot.approvals, preservingCurrentMode: approvalsPanel?.isVisible == true)
        if approvalsPanel == nil {
            let panel = GaddiWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 640),
                                    styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView, .nonactivatingPanel],
                                    backing: .buffered, defer: false)
            panel.title = "Gaddi"; panel.titlebarAppearsTransparent = true
            panel.hidesOnDeactivate = false
            panel.backgroundColor = CF.sunkNS; panel.isReleasedWhenClosed = false
            panel.minSize = NSSize(width: Metrics.panelWidth, height: 420)
            panel.contentView = NSHostingView(rootView: GaddiView(state: state, surface: .window).padding(.top, 24).background(CF.sunk))
            panel.center()
            // The window remembers its size and place.
            panel.setFrameAutosaveName("GaddiWindow")
            panel.delegate = self; approvalsPanel = panel
        }
        state.windowShown(wasVisible: approvalsPanel?.isVisible == true)
        renderApprovals()
        approvalsPanel?.orderFrontRegardless()
    }
    /// What the window shows follows the controller: the request asked for, and Now when one is waiting.
    private func renderApprovals() {
        state.request(requestedID)
    }

    // ---------------------------------------------------------------- notifications and decisions
    static func bannerID(_ who: String) -> String { "agent:" + who }
    static let chromeBannerID = "gaddi:chrome-recovery"
    static func ownerBannerID(_ id: String) -> String { "owner:" + id }
    static let ownerCategory = "gaddi.owner", ownerDoneAction = "gaddi.owner.done"
    private func notifyOwner(_ notice: OwnerNotice) {
        // One banner per notice; the broker already sends at most one per tab and step.
        let content = UNMutableNotificationContent()
        content.title = "Gaddi needs you"
        content.body = notice.text + ". Click to show the tab; Done when you have finished."
        content.sound = .default
        content.categoryIdentifier = Self.ownerCategory
        content.userInfo = ["owner": notice.id]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: Self.ownerBannerID(notice.id), content: content, trigger: nil)) { error in
            if let error { diagnostic("Owner notice failed: \(error.localizedDescription)") }
        }
    }
    private func notifyBrowser(_ text: String) {
        // One banner, replaced in place: the broker already sends at most one per incident.
        let content = UNMutableNotificationContent()
        content.title = "Gaddi · Chrome"
        content.body = text
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: Self.chromeBannerID, content: content, trigger: nil)) { error in
            if let error { diagnostic("Chrome notice failed: \(error.localizedDescription)") }
        }
    }
    private func notify(_ approval: Approval) {
        // One banner per chat, replaced as its requests arrive, so a burst is one notification, not a flood.
        // Lock-screen order: who asked (title), what (subtitle), why (body). `who` is already one clean line.
        let waiting = snapshot.approvals.filter { $0.who == approval.who && !$0.expired }.count
        let content = UNMutableNotificationContent()
        content.title = approval.who
        content.subtitle = waiting > 1 ? "\(waiting) requests waiting · latest: \(approval.notification())" : approval.notification()
        let why = approval.why.map { "Why: \($0)" + ($0.hasSuffix(".") ? "" : ".") } ?? ApprovalWords.reason(approval.reason)
        let project = approval.project.map { " Project: \($0)." } ?? ""
        let allows = approval.allows.map { " If you approve: \($0.prefix(1).lowercased() + $0.dropFirst())" } ?? ""
        content.body = why + project + allows + " Open Gaddi to decide."
        content.sound = waiting > 1 ? nil : .default
        content.userInfo = ["id": approval.id]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: Self.bannerID(approval.who), content: content, trigger: nil)) { error in
            if let error { diagnostic("Approval notification failed: \(error.localizedDescription)") }
        }
        // Notification authorization and Focus mode cannot hide the decision:
        // the authoritative snapshot also presents the panel, without authenticating.
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        // OWNER-NEEDED: a click on an owner notice asks the broker to show its tab (the browser_show path) and nothing
        // else: no approval, no consent, no "done". Only the default action (a click) gets here; a dismissal is never
        // delivered, because no category asks for it.
        if let owner = response.notification.request.content.userInfo["owner"] as? String {
            if owner.hasPrefix("own-"), approvalRequestID(owner) != nil {
                if response.actionIdentifier == UNNotificationDefaultActionIdentifier { showOwnerTab(owner) }
                else if response.actionIdentifier == Self.ownerDoneAction { ownerDone(owner) }
            }
            completionHandler(); return
        }
        DispatchQueue.main.async {
            let raw = response.notification.request.content.userInfo["id"] as? String ?? response.notification.request.identifier
            if let id = approvalRequestID(raw) { self.ownerAsked = true; self.requestApproval(id) }
            // A banner whose request has gone still opens the review: clicking it must always show something.
            else { self.openApprovals() }
        }; completionHandler()
    }
    private func showError(_ title: String, error: Error) {
        // Background failures stay readable without taking keyboard focus.
        errorText = "\(title): \(error.localizedDescription)"
        diagnostic(errorText!)
        render()
    }

    /// SHEET-CLEAR: before macOS draws a Touch ID sheet, or Gaddi an alert, the menu bar panel closes. At its menu level
    /// it would cover an alert, and kept open behind a sheet it would stay floating, no longer key, with nothing left to
    /// close it. The window is a normal window and stays.
    private func clearForSheet() { menuPanel?.dismiss() }
    private func authenticated(reason: String, operation: @escaping (LAContext) throws -> Void) {
        guard connected && keyReady && !busy else { return }
        clearForSheet()
        errorText = nil
        busy = true; render()
        authenticate(reason: reason) { [weak self] result in
            guard let self else { return }
            self.model.queue.async {
                var failure: Error?
                do {
                    let context = try result.get()
                    defer { context.invalidate() }
                    try operation(context)
                    self.model.refresh()
                } catch { failure = error }
                let finalError = failure
                DispatchQueue.main.async {
                    self.busy = false; self.render()
                    if let finalError { self.showError("Action was not completed", error: finalError) }
                    self.presentPendingApprovals()
                }
            }
        }
    }
    private func decide(_ approval: Approval, verb choice: String) {
        guard !approval.expired else { return }
        let remember = choice == "remember"
        let verb = remember ? "grant" : choice
        let action = remember ? approval.alwaysAllow.map { "Always allow \(KindWords.short($0.kind)) on \($0.site)" }
            ?? "Always allow \(approval.kind == "signin" ? "sign-in" : approval.kind == "upload" ? "uploads" : "this send action") on \(approval.site ?? "")" : verb == "grant" ? "Approve" : "Deny"
        // The Touch ID sheet is drawn by macOS, so it carries the substance: a session grant is named as one,
        // with how long it lasts and what it waives (the first three rules, then a count).
        let prompt: String
        if approval.kind == "grant" {
            let parts = ApprovalWords.grantParts(approval.detail)
            let more = parts.rules.count > 3 ? " and \(parts.rules.count - 3) more" : ""
            prompt = "\(action) a session grant for \(approval.caller) lasting \(parts.duration ?? "a while"): \(parts.rules.prefix(3).joined(separator: ", "))\(more)"
        } else {
            prompt = "\(action) \(approval.kind): \(approval.detail)"
        }
        authenticated(reason: prompt) { [self] context in
            try Decider(call: { try self.model.client.call($0, $1) })
                .decide(approval, verb: verb, remember: remember, sign: { try self.keys.sign($0, context: context).signature })
        }
    }
    /// One Touch ID for a whole group from one agent. Each request is still signed on its own, and only if it is
    /// still waiting and unchanged after authentication; a request that changed is skipped and named.
    private func decideAll(_ group: [Approval], verb: String) {
        let live = group.filter { !$0.expired }
        guard !live.isEmpty, ["grant", "deny"].contains(verb) else { return }
        // Invariant: bulk approval only for the tier a grant could cover; anything else is approved one by one.
        if verb == "grant" && live.contains(where: { $0.kind != "grant" && $0.zoneSites.isEmpty }) { return }
        let caller = live[0].caller
        let what = live.prefix(3).map { "\(ApprovalWords.title($0).verb) \(ApprovalWords.title($0).object)" }.joined(separator: "; ")
        let more = live.count > 3 ? " and \(live.count - 3) more" : ""
        authenticated(reason: "\(verb == "grant" ? "Approve" : "Deny") \(live.count) requests from \(caller): \(what)\(more)") { [self] context in
            let list = try model.client.call("approvals.list")
            let pending = (list["pending"] as? [JSONObject] ?? []).filter { $0["status"] as? String == "pending" }.compactMap(Approval.init)
            var skipped = 0
            for approval in live {
                guard let current = pending.first(where: { $0.id == approval.id }), !current.expired, current == approval else { skipped += 1; continue }
                let ts = Int64(Date().timeIntervalSince1970 * 1000)
                let signed = try keys.sign(try current.signingMessage(verb: verb, timestamp: ts), context: context)
                do {
                    _ = try model.client.call("approval.\(verb)", ["id": approval.id, "remember": false,
                        "proof": ["ts": ts, "sig": signed.signature.base64EncodedString()]])
                } catch { skipped += 1 }
            }
            if skipped > 0 { throw AppError("\(skipped) of \(live.count) had changed, expired or were already answered; the rest were done") }
        }
    }
    /// TEST-ZONE from a waiting request: its sites become test zones and the request is answered, with one Touch ID.
    private func makeZone(_ approval: Approval) {
        let sites = approval.zoneSites
        guard !sites.isEmpty, !approval.expired else { return }
        addZones(sites, answering: approval)
    }
    private func addZones(_ sites: [String], answering approval: Approval?) {
        guard !sites.isEmpty else { return }
        let named = sites.joined(separator: ", ")
        authenticated(reason: "Make \(named) a test zone: agents sign in, upload, post, delete and change account settings there without asking until you remove it") { [self] context in
            var refused: [String] = []
            for site in sites {
                let ts = Int64(Date().timeIntervalSince1970 * 1000)
                let signed = try keys.sign(try zoneAddMessage(site: site, timestamp: ts), context: context)
                do {
                    _ = try model.client.call("zones.add", ["site": site, "proof": ["ts": ts, "sig": signed.signature.base64EncodedString()]])
                } catch { refused.append(ApprovalWords.host(site)) }
            }
            // Fail first: the user chose standing test authority, so a one-time action is approved only when every
            // site really became a zone.
            if !refused.isEmpty { throw AppError("\(refused.joined(separator: ", ")) cannot be a test zone (a protected site, or not a whole https site); nothing was approved") }
            // A grant request the zones now cover is closed by the broker. A one-time action is approved too, so the
            // agent's retry with its id goes through; the zone answers every later one.
            if let approval, approval.kind != "grant" {
                let list = try model.client.call("approvals.list")
                let current = (list["pending"] as? [JSONObject] ?? []).filter { $0["status"] as? String == "pending" }
                    .compactMap(Approval.init).first { $0.id == approval.id }
                if let current, !current.expired, current == approval {
                    let ts = Int64(Date().timeIntervalSince1970 * 1000)
                    let signed = try keys.sign(try current.signingMessage(verb: "grant", timestamp: ts), context: context)
                    _ = try model.client.call("approval.grant", ["id": approval.id, "remember": false,
                        "proof": ["ts": ts, "sig": signed.signature.base64EncodedString()]])
                }
            }
        }
    }
    /// SANDBOX: one Touch ID makes a test zone a sandbox. Turning it off asks for none, because it only takes authority away.
    private func addSandbox(_ site: String) {
        let named = ApprovalWords.host(site)
        authenticated(reason: "Make \(named) a sandbox: agents may also pay, buy, order, transfer and send messages there without asking, until you turn it off") { [self] context in
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let signed = try keys.sign(try sandboxAddMessage(site: site, timestamp: ts), context: context)
            _ = try model.client.call("sandbox.add", ["site": site, "proof": ["ts": ts, "sig": signed.signature.base64EncodedString()]])
        }
    }
    private func removeSandbox(_ site: String) {
        guard connected, !busy else { return }
        model.queue.async { [self] in
            do { _ = try model.client.call("sandbox.remove", ["site": site]) }
            catch { DispatchQueue.main.async { self.showError("The sandbox was not turned off", error: error) } }
            model.refresh()
        }
    }
    private func removeZone(_ site: String) {
        // Removing a zone only takes authority away, so it asks for no Touch ID.
        guard connected, !busy else { return }
        model.queue.async { [self] in
            do { _ = try model.client.call("zones.remove", ["site": site]) }
            catch { DispatchQueue.main.async { self.showError("The test zone was not removed", error: error) } }
            model.refresh()
        }
    }
    private func endGrant(_ grant: SessionGrant) {
        // Ending a grant only removes authority, so it asks for no Touch ID. A grant that has
        // an ended grant is a successful result, not an error.
        guard connected, !busy else { return }
        model.queue.async { [self] in
            do {
                _ = try model.client.call("grants.revoke", ["id": grant.id])
            } catch {
                if !error.localizedDescription.contains("no such active session grant") {
                    DispatchQueue.main.async { self.showError("The grant was not ended", error: error) }
                }
            }
            model.refresh()
        }
    }
    private func turnOnRemote() {
        guard let candidate = snapshot.remote.candidate, connected, keyReady, !busy else { return }
        // The fingerprint is put in front of the user before anything is signed, so he can compare it with the one
        // his phone approver shows. Touch ID then signs that exact fingerprint. The button he pressed is in Gaddi's
        // own front panel, so the alert needs no activation of its own (only openApprovals ever takes focus).
        let alert = NSAlert()
        alert.messageText = "Turn on approving from your phone?"
        alert.informativeText = "The key waiting has the fingerprint \(shortFingerprint(candidate)). Check that your phone approver shows the same digits.\n\nIt will then be able to approve uploads, posts and deletes on the pages an agent names, and session grants of up to 2 hours. Payments, purchases, sign-in, security pages and sending messages stay Touch ID only."
        alert.addButton(withTitle: "Turn on with Touch ID")
        alert.addButton(withTitle: "Cancel")
        clearForSheet()
        alerting = true
        let answer = alert.runModal()
        alerting = false
        guard answer == .alertFirstButtonReturn else { return }
        authenticated(reason: "Turn on approving from your phone for the key \(shortFingerprint(candidate))") { [self] context in
            // What he confirmed must still be what is waiting after he authenticates.
            let current = try model.client.call("remote.status")
            guard let status = RemoteStatus(current), status.candidate == candidate else {
                throw AppError("The phone approver's key changed. Look at its new fingerprint and try again.")
            }
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let message = try remoteEnableMessage(fingerprint: candidate, timestamp: ts)
            let signed = try keys.sign(message, context: context)
            _ = try model.client.call("remote.enable", ["fingerprint": candidate,
                "proof": ["ts": ts, "sig": signed.signature.base64EncodedString()]])
        }
    }
    private func turnOffRemote() {
        // Ending it only removes authority, so it asks for no Touch ID. Already off is a successful result.
        guard connected, !busy else { return }
        model.queue.async { [self] in
            do {
                _ = try model.client.call("remote.disable")
            } catch {
                DispatchQueue.main.async { self.showError("Phone approvals were not turned off", error: error) }
            }
            model.refresh()
        }
    }
    private func revokeSend(_ rule: SendPermission) {
        authenticated(reason: "Require approval for \(rule.label.lowercased()) on \(rule.site)") { [self] context in
            let list = try model.client.call("sends.remembered")
            guard let rows = list["rules"] as? [JSONObject], rows.compactMap(SendPermission.init).contains(rule) else {
                throw AppError("This send permission has already been revoked")
            }
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let signed = try keys.sign(rule.revokeMessage(timestamp: ts), context: context)
            var parameters = rule.parameters
            parameters["proof"] = ["ts": ts, "sig": signed.signature.base64EncodedString()]
            _ = try model.client.call("sends.revoke", parameters)
        }
    }
    private func revokeUpload(_ site: String) {
        authenticated(reason: "Require approval for uploads on \(site)") { [self] context in
            let list = try model.client.call("uploads.remembered")
            guard let sites = list["sites"] as? [String], sites.contains(site) else {
                throw AppError("This upload permission has already been revoked")
            }
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let signed = try keys.sign(uploadRevokeMessage(site: site, timestamp: ts), context: context)
            _ = try model.client.call("uploads.revoke", ["site": site,
                "proof": ["ts": ts, "sig": signed.signature.base64EncodedString()]])
        }
    }
    private func revokeSignin(_ site: String) {
        authenticated(reason: "Require approval for sign-in on \(site)") { [self] context in
            let list = try model.client.call("signin.remembered")
            guard let sites = list["sites"] as? [String], sites.contains(site) else {
                throw AppError("This sign-in grant has already been revoked")
            }
            let ts = Int64(Date().timeIntervalSince1970 * 1000)
            let message = try signinRevokeMessage(site: site, timestamp: ts)
            let signed = try keys.sign(message, context: context)
            _ = try model.client.call("signin.revoke", ["site": site,
                "proof": ["ts": ts, "sig": signed.signature.base64EncodedString()]])
        }
    }

    // ---------------------------------------------------------------- what the views ask for
    private func actions() -> GaddiActions {
        var a = GaddiActions()
        a.decide = { [weak self] approval, verb in self?.decide(approval, verb: verb) }
        a.decideAll = { [weak self] approvals, verb in self?.decideAll(approvals, verb: verb) }
        a.zone = { [weak self] approval in self?.makeZone(approval) }
        a.endGrant = { [weak self] grant in self?.endGrant(grant) }
        a.showNotice = { [weak self] notice in self?.showNoticeTab(notice) }
        a.doneNotice = { [weak self] notice in
            guard notice.id.hasPrefix("own-"), approvalRequestID(notice.id) != nil else { return }
            self?.ownerDone(notice.id)
        }
        a.revokeSignin = { [weak self] site in self?.revokeSignin(site) }
        a.revokeUpload = { [weak self] site in self?.revokeUpload(site) }
        a.revokeSend = { [weak self] rule in self?.revokeSend(rule) }
        a.removeZone = { [weak self] site in self?.removeZone(site) }
        a.endSandbox = { [weak self] site in self?.removeSandbox(site) }
        a.remoteOn = { [weak self] in self?.turnOnRemote() }
        a.remoteOff = { [weak self] in self?.turnOffRemote() }
        a.tighten = { [weak self] draft in self?.tighten(draft) }
        a.save = { [weak self] in self?.saveStaged() }
        a.openWindow = { [weak self] in self?.menuPanel?.dismiss(); self?.requestedID = nil; self?.openApprovals() }
        a.quit = { [weak self] in self?.quit() }
        return a
    }
    /// STAGED: the tightenings and Save run in StagedHost, the same code tests/app/staged.swift drives.
    private lazy var stagedHost = StagedHost(state: state, hooks: StagedHost.Hooks(
        call: { [unowned self] in try self.model.client.call($0, $1) },
        work: { [unowned self] block in self.model.queue.async(execute: block) },
        main: { block in DispatchQueue.main.async(execute: block) },
        refresh: { [unowned self] in self.model.refresh() },
        showAll: { [unowned self] in
            // STAGED-WORDS: the sheet will say "listed in Gaddi", and the panel closes for the sheet (SHEET-CLEAR), so
            // the list is shown in the window.
            if self.menuPanel?.isVisible == true { self.menuPanel?.dismiss(); self.requestedID = nil; self.openApprovals() }
        },
        authenticated: { [unowned self] reason, operation in
            self.authenticated(reason: reason) { context in
                try operation { try self.keys.sign($0, context: context).signature }
            }
        }))
    private func tighten(_ draft: KindsDraft) { stagedHost.tighten(draft) }
    private func saveStaged() { stagedHost.save() }
    /// OWNER-NEEDED: shows the tab and nothing else, as a click on its banner does.
    private func showNoticeTab(_ notice: OwnerNotice) {
        guard notice.id.hasPrefix("own-"), approvalRequestID(notice.id) != nil else { return }
        showOwnerTab(notice.id)
    }
    /// OWNER-SHOW: the broker selects the tab and focuses its Chrome window (owner.show); then Chrome itself is brought in
    /// front of the other apps. Why: the broker's own show only asks for attention, and macOS lets an app in the
    /// background raise itself only when the active app yields to it, so Gaddi, which the owner just clicked, yields.
    /// Before this the card's "Show the tab" selected the tab in a window that stayed behind everything (4 Dec 2026).
    private func showOwnerTab(_ id: String) {
        model.queue.async { [weak self] in
            do {
                _ = try self?.model.client.call("owner.show", ["id": id])
                DispatchQueue.main.async { self?.menuPanel?.dismiss(); bringChromeForward() }
            } catch { diagnostic("Owner notice tab not shown: \(error.localizedDescription)") }
        }
    }
    /// OWNER-DONE: ends the notice; the agent waiting on it hears "done" and looks again. Approves nothing.
    private func ownerDone(_ id: String) {
        model.queue.async { [weak self] in
            do { _ = try self?.model.client.call("owner.done", ["id": id]) }
            catch { diagnostic("Owner notice not ended: \(error.localizedDescription)") }
            self?.model.refresh()
        }
    }
    /// More's About tile: whether the extension is connected (bridge.status, a read the broker does not audit).
    private func readExtension() {
        model.queue.async { [weak self] in
            guard let self else { return }
            let connected = (try? self.model.client.call("bridge.status"))?["connected"] as? Bool
            DispatchQueue.main.async { if self.state.extensionConnected != connected { self.state.extensionConnected = connected } }
        }
    }

    // ---------------------------------------------------------------- the menu bar panel
    /// The status item toggles the panel. It takes the keyboard without activating Gaddi and closes on Escape,
    /// Command-W or a click elsewhere; the window is opened from it, never instead of it.
    @objc private func togglePanel() {
        if let panel = menuPanel, panel.isVisible { panel.dismiss(); return }
        guard let button = statusItem.button, let anchor = button.window else { return }
        let screen = anchor.screen ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let height = min(visible.height - 24, 640)
        let host = NSHostingView(rootView: GaddiView(state: state, surface: .panel, height: height))
        let panel = menuPanel ?? MenuPanel(content: host)
        if menuPanel == nil {
            panel.keepOpen = { [weak self] in self?.busy == true || self?.alerting == true }
            panel.onClose = { [weak self] in self?.state.cancelDrag(); self?.state.confirmTakeBack = false }
            menuPanel = panel
        } else if let frame = panel.contentView, let old = frame.subviews.first as? NSHostingView<GaddiView> {
            old.rootView = GaddiView(state: state, surface: .panel, height: height)
        }
        state.opened(.panel)
        let itemFrame = anchor.convertToScreen(button.convert(button.bounds, to: nil))
        let x = min(max(itemFrame.midX - Metrics.panelWidth / 2, visible.minX + 8), visible.maxX - Metrics.panelWidth - 8)
        panel.setFrame(NSRect(x: x, y: itemFrame.minY - 6 - height, width: Metrics.panelWidth, height: height), display: true)
        panel.makeKeyAndOrderFront(nil)
    }
}

/// OWNER-SHOW: the running Chrome the extension lives in, brought in front of other apps. Stable Chrome first; the others
/// only when it is not running.
let chromeBundleIDs = ["com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary",
                       "org.chromium.Chromium", "com.google.chrome.for.testing"]
@MainActor func bringChromeForward() {
    for id in chromeBundleIDs {
        guard let chrome = NSRunningApplication.runningApplications(withBundleIdentifier: id).first else { continue }
        NSApp.yieldActivation(to: chrome)
        chrome.activate()
        return
    }
}
