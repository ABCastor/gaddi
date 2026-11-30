import assert from 'node:assert/strict';
import fs from 'node:fs';

let controller = fs.readFileSync(new URL('../../app/Sources/AppController.swift', import.meta.url), 'utf8');
// Each mutation breaks one rule in a copy of the source held in memory; the assertion guarding it must fail by name.
const MUTATIONS: Record<string, [string, string]> = {
  AUTO_FOCUS: ['requestedID = nil\n            showApprovals()', 'requestedID = nil\n            openApprovals()'],
  SHEET_STAYS: ['guard connected && keyReady && !busy else { return }\n        clearForSheet()', 'guard connected && keyReady && !busy else { return }'],
  ALERT_COVERED: ['clearForSheet()\n        alerting = true', 'alerting = true'],
  HOLD_TAB: ['state.windowShown(wasVisible: approvalsPanel?.isVisible == true)', 'state.tab = .now'],
};
const mutation = MUTATIONS[process.argv[2] ?? ''];
if (process.argv[2]) {
  assert.ok(mutation && controller.split(mutation[0]).length === 2, `the ${process.argv[2]} mutation target exists once`);
  controller = controller.replace(mutation[0], () => mutation[1]);
}
// Comments cannot satisfy a presentation or activation check.
controller = controller.replace(/^\s*\/\/[^\n]*/gm, '');
const main = fs.readFileSync(new URL('../../app/Sources/main.swift', import.meta.url), 'utf8');
const windows = fs.readFileSync(new URL('../../app/Sources/Windows.swift', import.meta.url), 'utf8').replace(/^\s*\/\/[^\n]*/gm, '');
const body = (start: string, end: string) => controller.slice(controller.indexOf(start), controller.indexOf(end, controller.indexOf(start)));
const notify = body('private func notify(', 'func userNotificationCenter');
assert.match(notify, /UNUserNotificationCenter.current\(\).add/);
assert.doesNotMatch(notify, /openApprovals|activate|makeKeyAndOrderFront/);
assert.doesNotMatch(body('private func render()', '@objc private func quit()'), /openApprovals\(\)|NSApp\.activate|makeKeyAndOrderFront/);
assert.doesNotMatch(body('private func renderApprovals()', 'private func notify('), /openApprovals\(\)|NSApp\.activate|makeKeyAndOrderFront/);
const error = body('private func showError(', 'private func authenticated(');
assert.match(error, /errorText =/);
assert.match(error, /render\(\)/);
assert.doesNotMatch(error, /NSAlert|runModal|openApprovals|activate|makeKeyAndOrderFront/);
assert.equal((controller.match(/NSApp.activate\(/g) || []).length, 1);
assert.match(body('@objc private func openApprovals(', 'private func renderApprovals('), /NSApp.activate/);
assert.match(body('didReceive response:', 'private func showError('), /self.requestApproval\(id\)/);
// The menu bar panel's "Open Gaddi window" is the explicit open (it was a menu item's #selector(openApprovals)).
assert.match(controller, /a\.openWindow = \{[^\n]*self\?\.openApprovals\(\)/);
assert.doesNotMatch(body('private func requestApproval(', 'func applicationDidFinishLaunching'), /openApprovals|activate|authenticate/);
const pending = body('private func presentPendingApprovals()', '@objc private func openApprovals()');
assert.match(pending, /snapshot.approvals.contains\(where: \{ \$0.id == id && !\$0.expired \}\)/);
assert.match(pending, /visibility.shouldPresent\(snapshot.approvals, busy: busy\)/);
assert.doesNotMatch(pending, /authenticate|authenticated|decide\(/);
const automatic = pending.slice(pending.indexOf('if visibility.shouldPresent'));
assert.doesNotMatch(automatic, /openApprovals\(|NSApp\.activate|makeKey/,
  'automatic approval presentation must not take focus');
assert.match(automatic, /showApprovals\(\)/);
const show = body('private func showApprovals()', 'private func renderApprovals()');
assert.match(show, /orderFrontRegardless\(\)/);
assert.match(show, /styleMask: \[[^\]]*\.nonactivatingPanel/);
assert.match(show, /panel.hidesOnDeactivate = false/);
assert.doesNotMatch(show, /NSApp\.activate|makeKey/);
assert.match(body('@objc private func openApprovals()', 'private func showApprovals()'), /makeKeyAndOrderFront/);
assert.match(pending.slice(0, pending.indexOf('if visibility.shouldPresent')), /openApprovals\(\)/);
assert.match(body('model.onSnapshot =', 'model.onPending ='), /presentPendingApprovals\(\)/);
// The status item opens a panel, not a tracking menu: its action is installed once, polls never build or open the
// panel, and the panel takes the keyboard without activating Gaddi.
assert.equal((controller.match(/statusItem.button\?\.action = /g) || []).length, 1, 'the status item action is installed once');
assert.match(controller, /statusItem.button\?\.action = #selector\(togglePanel\)/);
assert.doesNotMatch(body('private func render()', '@objc private func quit()'), /MenuPanel\(|NSMenu\(|togglePanel|makeKeyAndOrderFront/, 'polls update the existing panel');
assert.doesNotMatch(body('@objc private func togglePanel()', '\n}\n'), /NSApp\.activate|openApprovals/, 'opening the panel does not activate Gaddi');
const panelStart = windows.search(/class MenuPanel\b/);
assert.ok(panelStart >= 0, 'the menu bar panel class exists');
const menuPanel = windows.slice(panelStart, windows.indexOf('\n}\n', panelStart));
assert.match(menuPanel, /styleMask: \[\.borderless, \.nonactivatingPanel\]/, 'the menu bar panel never activates Gaddi');
assert.match(menuPanel, /hidesOnDeactivate = false/);
assert.match(pending, /visibility.shouldDismiss\(snapshot.approvals, connected: connected, busy: busy, hasError: errorText != nil\)/);
assert.match(pending, /approvalsPanel\?\.orderOut\(nil\)/);
assert.match(body('private func showApprovals()', 'private func renderApprovals()'), /visibility.opened\(snapshot.approvals, preservingCurrentMode: approvalsPanel\?\.isVisible == true\)/);
assert.match(body('@objc private func openApprovals()', 'private func showApprovals()'), /visibility.opened\(snapshot.approvals\)/);
assert.doesNotMatch(main, /existing.activate/);
assert.ok(main.indexOf('if arguments == ["--headless-check"]') < main.indexOf('let application = NSApplication.shared'));
const open = body('@objc private func openApprovals()', 'private func showApprovals()');
assert.match(open, /approvalsPanel\?\.level = \.floating[\s\S]*reviewFloat\.opened\(\)/, 'an opened review floats and starts its float rule');
assert.match(open, /NSEvent\.addGlobalMonitorForEvents\(matching: \[\.leftMouseDown, \.rightMouseDown, \.otherMouseDown\]\)[\s\S]*reviewFloat\.clickedInOtherApp\(\)[\s\S]*stopFloating\(\)/,
  'ASSERT_REVIEW_YIELDS: a click in another app drops the floating review');
assert.match(controller, /addObserver\(self, selector: #selector\(otherAppActivated\(_:\)\),\s*name: NSWorkspace\.didActivateApplicationNotification/,
  'ASSERT_REVIEW_YIELDS: switching apps is observed');
assert.match(body('@objc private func otherAppActivated(', 'private func stopFloating()'), /reviewFloat\.otherAppActivated\(\)[\s\S]*stopFloating\(\)/,
  'ASSERT_REVIEW_YIELDS: an app switch after the handback grace drops the floating review');
assert.match(body('private func stopFloating()', 'func windowWillClose('), /approvalsPanel\?\.level = \.normal[\s\S]*NSEvent\.removeMonitor/,
  'ASSERT_REVIEW_YIELDS: dropping returns the window to a normal level and stops watching clicks');
assert.match(body('func windowWillClose(', 'func applicationShouldHandleReopen('), /reviewFloat\.closed\(\); stopFloating\(\)/);
assert.equal((controller.match(/\.level = \.floating/g) || []).length, 1, 'only an explicit open floats the review');
// SHEET-CLEAR: the menu bar panel closes before a Touch ID sheet and before the phone alert, so it can neither cover the
// alert (.popUpMenu is above an alert's level) nor stay floating after the sheet with nothing left to close it.
assert.match(body('private func clearForSheet()', 'private func authenticated('), /menuPanel\?\.dismiss\(\)/);
const auth = body('private func authenticated(', 'private func decide(');
assert.ok(auth.indexOf('clearForSheet()') >= 0 && auth.indexOf('clearForSheet()') < auth.indexOf('authenticate(reason:'),
  'SHEET-CLEAR: the panel closes before the Touch ID sheet');
const remote = body('private func turnOnRemote()', 'private func turnOffRemote()');
assert.ok(remote.indexOf('clearForSheet()') >= 0 && remote.indexOf('clearForSheet()') < remote.indexOf('runModal()'),
  'SHEET-CLEAR: the panel closes before the phone alert');
// HOLD-QUIET: showing the window for a hold changes no tab but the hidden window's own, and the hold path never
// touches the menu bar panel.
assert.doesNotMatch(show, /state\.tab\b|tabs\[\.panel\]/, 'HOLD-QUIET: a hold switches no tab of a surface the user is in');
assert.match(show, /state\.windowShown\(wasVisible: approvalsPanel\?\.isVisible == true\)/, 'HOLD-QUIET: a hold switches no tab of a surface the user is in');
assert.doesNotMatch(pending, /menuPanel/, 'HOLD-QUIET: a hold never touches the menu bar panel');
console.log('PASS app background: automatic pending snapshots show a nonactivating panel without making it key; explicit opens still activate');
