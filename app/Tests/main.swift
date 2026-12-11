// Non-interactive checks for the production protocol parser and socket client.
import Foundation
import AppKit
var passed = 0
func check(_ condition: @autoclosure () -> Bool, _ label: String) {
    guard condition() else { diagnostic("FAIL \(label)"); exit(1) }
    passed += 1; print("PASS \(label)")
}
func rejects(_ label: String, _ body: () throws -> Void) {
    do { try body(); diagnostic("FAIL \(label): accepted"); exit(1) }
    catch { passed += 1; print("PASS \(label)") }
}
let object: JSONObject = ["id": "a1", "kind": "click", "tab": 42, "detail": "click Pay café",
                          "expiresAt": "2099-01-01T00:00:00.000Z"]
let approval = Approval(object)!
check(approval.imagePath == nil && approval.box == nil, "old approval decodes without a picture")
var pictured = object
pictured["imagePath"] = "/disposable/approval.jpg"
pictured["box"] = ["x": 12.5, "y": 20, "width": 100, "height": 40]
let pictureApproval = Approval(pictured)!
check(pictureApproval.imagePath == "/disposable/approval.jpg" && pictureApproval.box?.x == 12.5 &&
      pictureApproval.box?.y == 20 && pictureApproval.box?.width == 100 && pictureApproval.box?.height == 40,
      "picture path and pixel box decode")
check(try! pictureApproval.signingMessage(verb: "grant", timestamp: 1) == approval.signingMessage(verb: "grant", timestamp: 1),
      "display-only picture leaves signing message unchanged")
for invalid: Any in [NSNull(), "box", ["x": 1, "y": 2, "width": 3],
                     ["x": -1, "y": 0, "width": 3, "height": 4],
                     ["x": 0, "y": 0, "width": 0, "height": 4],
                     ["x": "1", "y": 0, "width": 3, "height": 4],
                     ["x": true, "y": 0, "width": 3, "height": 4],
                     ["x": 0, "y": Double.infinity, "width": 3, "height": 4],
                     ["x": 0, "y": 0, "width": Double.nan, "height": 4]] {
    var invalidPicture = pictured; invalidPicture["box"] = invalid
    let decoded = Approval(invalidPicture)
    check(decoded != nil && decoded?.box == nil, "malformed picture box ignored without dropping approval")
}
// DRAG-PICTURE: a drag's two marks decode together; half a drag, or a box beside drag marks, keeps no mark at all.
var dragged = object
dragged["imagePath"] = "/disposable/approval.jpg"
dragged["drag"] = ["from": ["x": 1, "y": 2, "width": 28, "height": 28], "to": ["x": 300, "y": 120, "width": 28, "height": 28]]
let dragApproval = Approval(dragged)!
check(dragApproval.drag?.from.x == 1 && dragApproval.drag?.to.x == 300 && dragApproval.drag?.to.y == 120 && dragApproval.box == nil,
      "drag start and end marks decode")
check(try! dragApproval.signingMessage(verb: "grant", timestamp: 1) == approval.signingMessage(verb: "grant", timestamp: 1),
      "display-only drag marks leave signing message unchanged")
var halfDrag = dragged; halfDrag["drag"] = ["from": ["x": 1, "y": 2, "width": 28, "height": 28]]
check(Approval(halfDrag)?.drag == nil, "half a drag keeps no marks")
var bothMarks = dragged; bothMarks["box"] = ["x": 1, "y": 2, "width": 28, "height": 28]
check(Approval(bothMarks)?.drag == nil && Approval(bothMarks)?.box == nil, "a box beside drag marks is ambiguous and keeps neither")
for invalid: Any in [NSNull(), 123, ""] {
    var invalidPicture = pictured; invalidPicture["imagePath"] = invalid
    let decoded = Approval(invalidPicture)
    check(decoded != nil && decoded?.imagePath == nil, "malformed image path ignored without dropping approval")
}
let expected = "a1|click|42|543eecf500fcd27381ea367fb0d7efec6916fcd2c33abfac78f16b004d7bf957|1700000000000"
check(try! approval.signingMessage(verb: "grant", timestamp: 1_700_000_000_000) == "grant|" + expected, "grant proof matches Node SHA-256 UTF-8 fixture")
check(try! approval.signingMessage(verb: "deny", timestamp: 1_700_000_000_000) == "deny|" + expected, "deny binds the same action tuple")
rejects("invalid verb rejected") { _ = try approval.signingMessage(verb: "approve", timestamp: 1) }
var bad = object; bad["id"] = "a|2"
rejects("ambiguous proof tuple rejected") { _ = try Approval(bad)!.signingMessage(verb: "grant", timestamp: 1) }
check(!approval.expired, "ISO expiry parsed")
bad = object; bad["expiresAt"] = "invalid"
check(Approval(bad)!.expired, "missing valid expiry fails closed")
check(instant(1_700_000_000_000 as NSNumber)?.timeIntervalSince1970 == 1_700_000_000, "numeric timestamps are milliseconds")
check(approvalRequestID("a_12-XYZ") == "a_12-XYZ", "approval launch ID accepts safe identity")
for id in ["", "a|2", "a\n2", "../a", String(repeating: "a", count: 129)] {
    check(approvalRequestID(id) == nil, "invalid approval launch identity rejected")
}
bad = object; bad["tab"] = NSNull()
check(try! Approval(bad)!.signingMessage(verb: "grant", timestamp: 1).hasPrefix("grant|a1|click||"), "new-tab approval signs empty tab")
// Session grants: the broker's list decodes into what the panel shows, and the card is read from the signed text.
let grantObject: JSONObject = ["id": "g1", "caller": "codex", "label": "Update the profile",
                               "rules": ["upload https://github.com/settings", "post https://www.linkedin.com/company"],
                               "createdAt": "2099-01-01T00:00:00.000Z", "expiresAt": "2099-01-01T03:00:00.000Z", "mine": false]
let sessionGrant = SessionGrant(grantObject)!
check(sessionGrant.id == "g1" && sessionGrant.caller == "codex" && sessionGrant.label == "Update the profile"
      && sessionGrant.rules.count == 2 && !sessionGrant.expired, "session grant decodes with its caller, label and rules")
var unlabeledGrant = grantObject; unlabeledGrant["label"] = NSNull()
check(SessionGrant(unlabeledGrant)?.label == nil, "a grant without a label decodes without one")
let malformedGrants: [JSONObject] = [
    ["id": "g2"],
    ["id": "", "rules": ["upload https://a.example/x"], "expiresAt": "2099-01-01T00:00:00.000Z"],
    ["id": "g3", "rules": [] as [String], "expiresAt": "2099-01-01T00:00:00.000Z"],
    ["id": "g4", "rules": ["upload https://a.example/x"], "expiresAt": "invalid"],
    ["id": "g5", "rules": "upload https://a.example/x", "expiresAt": "2099-01-01T00:00:00.000Z"],
]
for malformed in malformedGrants { check(SessionGrant(malformed) == nil, "a malformed session grant is rejected, never half-shown") }
check(SessionGrant(["id": "g6", "rules": ["upload https://a.example/x"], "expiresAt": "2000-01-01T00:00:00.000Z"])!.expired, "an ended grant reads as expired")
let grantApproval = Approval(["id": "grant1", "kind": "grant", "caller": "codex", "reason": "session grant",
    "detail": "post on www.linkedin.com/company\nupload on github.com/settings\nfor 3 hours\n“Update the profile”",
    "expiresAt": "2099-01-01T00:00:00.000Z"])!
check(ApprovalWords.title(grantApproval).verb == "work without asking you" && ApprovalWords.title(grantApproval).object == "for 3 hours",
      "a session grant is worded as working unattended for a time")
check(grantApproval.notification() == "Work without asking you for 3 hours: post on www.linkedin.com/company, upload on github.com/settings", "the banner says the same")
check(ApprovalWords.place(grantApproval) == "post on www.linkedin.com/company\nupload on github.com/settings" && grantApproval.why == "Update the profile",
      "the card lists every rule, then the agent's own words")
check(ApprovalWords.reason("session grant") == "Payments, purchases, sending messages, sign-in and security changes still ask you every time.",
      "the card says what still asks every time")
// Who asked and why: decoded from the broker's context as one clean line each, and never part of what is signed.
let withContext: JSONObject = ["id": "ctx1", "kind": "click", "caller": "pi", "tab": 7, "detail": "Delete test item", "reason": "verb:delete",
    "url": "http://127.0.0.1:18777/", "allows": "This one action, once, within 10 minutes at most.",
    "context": ["agent": "Pi", "chat": "Garmin\u{202E} cleanup\n", "project": "Fitness App", "why": "Remove the duplicate test course"],
    "expiresAt": "2099-01-01T00:00:00.000Z"]
let contextual = Approval(withContext)!
check(contextual.who == "Pi · Garmin cleanup" && contextual.project == "Fitness App" && contextual.why == "Remove the duplicate test course"
      && contextual.allows == "This one action, once, within 10 minutes at most.", "a held action decodes who asked, its project, why and what approving allows")
check(contextual.notification() == "Click “Delete test item” on 127.0.0.1:18777", "the banner names the action and its place")
var bare = withContext; bare["context"] = nil; bare["allows"] = nil
let plain = Approval(bare)!
check(plain.who == "pi" && plain.why == nil && plain.allows == nil, "a request from before context still decodes, named by its caller")
let signedWith = try? contextual.signingMessage(verb: "grant", timestamp: 1), signedWithout = try? plain.signingMessage(verb: "grant", timestamp: 1)
check(signedWith != nil && signedWith == signedWithout, "context never changes the signed message")
// The labelled grant above already proves rules, duration and description are read from the signed text; this one has no description.
let plainGrant = ApprovalWords.grantParts("upload on github.com/settings\nfor 5 minutes")
check(plainGrant.rules == ["upload on github.com/settings"] && plainGrant.duration == "5 minutes" && plainGrant.label == nil,
      "a grant without a description is read back without one")
check(ApprovalWords.rule("upload https://github.com/settings") == "upload on github.com/settings"
      && ApprovalWords.rule("post https://www.linkedin.com/") == "post on www.linkedin.com"
      && ApprovalWords.rule("upload http://localhost:3000/app") == "upload on http://localhost:3000/app", "canonical rules read as the card lists them")
check(!grantApproval.canRemember, "a session grant never offers Always allow")
// GRANT-ORIGIN: the broker's scope is read as given, and a site is named exactly (www. kept, http:// shown).
var scoped: JSONObject = ["id": "grant1", "kind": "grant", "caller": "codex", "reason": "session grant",
    "detail": "post on www.linkedin.com/company\nupload on github.com/settings\nfor 3 hours\n“Update the profile”",
    "expiresAt": "2099-01-01T00:00:00.000Z"]
scoped["scope"] = ["covers": ["https://app.example.com", 7, "https://app.example.com/settings"], "hint": "Covers only app.example.com; www.example.com is not included."]
let scopedApproval = Approval(scoped)!
check(scopedApproval.covers == ["https://app.example.com", "https://app.example.com/settings"]
      && scopedApproval.originHint == "Covers only app.example.com; www.example.com is not included.", "the covered scope and the sibling line are parsed")
check(grantApproval.covers.isEmpty && grantApproval.originHint == nil, "no scope from the broker is no scope")
check(try! scopedApproval.signingMessage(verb: "grant", timestamp: 1) == (try! grantApproval.signingMessage(verb: "grant", timestamp: 1)), "the scope never changes the signed message")
check(ApprovalWords.site("https://www.example.com") == "www.example.com" && ApprovalWords.site("http://localhost:3000") == "http://localhost:3000"
      && ApprovalWords.site("https://app.example.com:8443") == "app.example.com:8443", "a site is named exactly")
check(try! grantApproval.signingMessage(verb: "grant", timestamp: 1).hasPrefix("grant|grant1|grant||"), "a session grant signs the ordinary tuple with an empty tab")
rejects("a session grant cannot sign a remember choice") { _ = try grantApproval.signingMessage(verb: "grant", timestamp: 1, remember: true) }
// Approving from the user's other device: the status the broker reports, the fingerprint the user compares with his
// phone approver's, the text Touch ID signs to turn it on, and the requests it answered.
let sampleFingerprint = String(repeating: "0123456789abcdef", count: 4)
check(isKeyFingerprint(sampleFingerprint), "a sha256 hex fingerprint is accepted")
for malformed in ["", "abc", String(sampleFingerprint.dropLast()), sampleFingerprint.uppercased(), String(repeating: "g", count: 64), sampleFingerprint + "0"] {
    check(!isKeyFingerprint(malformed), "a malformed fingerprint is never shown or signed")
}
check(shortFingerprint(sampleFingerprint) == "0123 4567 89ab cdef", "the owner compares the first sixteen digits, in groups of four")
check(try! remoteEnableMessage(fingerprint: sampleFingerprint, timestamp: 1_700_000_000_000) == "remote.enable|\(sampleFingerprint)|1700000000000",
      "Touch ID signs the exact fingerprint and the time")
rejects("a turn-on message for a malformed fingerprint is refused") { _ = try remoteEnableMessage(fingerprint: "abc", timestamp: 1) }
let phoneOff = RemoteStatus(["enabled": false, "candidate": ["fingerprint": sampleFingerprint]])!
check(!phoneOff.enabled && phoneOff.candidate == sampleFingerprint && phoneOff.fingerprint == nil, "an off status carries only the key that is waiting")
let phoneOn = RemoteStatus(["enabled": true, "fingerprint": sampleFingerprint, "enabledAt": "2099-01-01T00:00:00.000Z", "candidate": NSNull()])!
check(phoneOn.enabled && phoneOn.fingerprint == sampleFingerprint && phoneOn.enabledAt != nil && phoneOn.candidate == nil,
      "an on status carries its key and since when")
check(RemoteStatus(["enabled": true, "fingerprint": "not a fingerprint"])?.fingerprint == nil, "a damaged fingerprint is dropped, never shown")
check(RemoteStatus(["enabled": true, "fingerprint": "not a fingerprint"])?.enabled == true, "but the switch still reads as on, so it can be turned off")
check(RemoteStatus([:]) == nil && RemoteStatus(["enabled": "yes"]) == nil, "a status without a plain yes or no is rejected")
check(RemoteStatus() == RemoteStatus(["enabled": false])!, "nothing known means off")
let answeredObject: JSONObject = ["id": "r1", "kind": "click", "caller": "Marcus", "url": "https://example.test/shop", "detail": "Post",
    "reason": "verb:post", "status": "used", "by": "remote", "decidedAt": "2099-01-01T14:02:00.000Z", "resolvedAt": "2099-01-01T14:09:00.000Z"]
var phoneApprovedGrant = grantObject; phoneApprovedGrant["approver"] = "remote"
check(SessionGrant(phoneApprovedGrant)?.approver == "remote" && sessionGrant.approver == nil, "a grant the phone approved says so, and a Touch ID grant does not")
check(SessionGrant(phoneApprovedGrant)!.summary.hasSuffix("\nApproved from your phone") && !sessionGrant.summary.contains("phone"),
      "the panel lists who approved a grant only when it was the phone")
phoneApprovedGrant["approver"] = "someone"
check(SessionGrant(phoneApprovedGrant)?.approver == nil, "an approver the app does not know is not shown")
let phoneAnswer = RemoteDecision(answeredObject)!
check(phoneAnswer.approved && phoneAnswer.at == instant("2099-01-01T14:02:00.000Z"),
      "an answer from the phone decodes, and its time is when it was decided, not when the agent used it")
check(phoneAnswer.line == "Approved from phone: Marcus click “Post” on example.test/shop, \(displayTime(phoneAnswer.at))",
      "it reads as one line: who, what, where, when")
var phoneDenial = answeredObject; phoneDenial["status"] = "denied"
check(RemoteDecision(phoneDenial)?.approved == false && RemoteDecision(phoneDenial)!.line.hasPrefix("Denied from phone: "), "a denial reads as one")
for (field, value) in [("by", "signed-proof"), ("status", "cancelled"), ("status", "expired"), ("status", "pending")] {
    var other = answeredObject; other[field] = value
    check(RemoteDecision(other) == nil, "only an answer the phone really gave is listed (\(field) \(value))")
}
var untimed = answeredObject; untimed["decidedAt"] = nil; untimed["resolvedAt"] = nil
check(RemoteDecision(untimed) == nil, "an answer with no readable time is not listed")
var phoneGrant = answeredObject; phoneGrant["kind"] = "grant"; phoneGrant["detail"] = "upload on github.com/settings\nfor 2 hours"
check(RemoteDecision(phoneGrant)!.line == "Approved from phone: Marcus work without asking you for 2 hours, \(displayTime(phoneAnswer.at))",
      "a session grant is listed without its rule list")
// SANDBOX: its own signed message, and the Test zones section offers it on a zone and shows it on a sandbox.
check(try! sandboxAddMessage(site: "https://staging.example.com", timestamp: 1_700_000_000_000) == "sandbox.add|https://staging.example.com|1700000000000",
      "turning a sandbox on signs sandbox.add, never zones.add")
rejects("a sandbox site with a separator is refused before signing") { _ = try sandboxAddMessage(site: "https://a.example|x", timestamp: 1) }
// The Test zones view (its sandbox switch, the mark and the warning) is checked in tests/app/card.swift.
// OWNER-NEEDED: a notice is an exact origin and a one-line reason; anything else never reaches the screen.
let ownerRow: JSONObject = ["id": "own-1a2b", "tab": 42, "origin": "https://example.test", "step": "password",
    "reason": "finish signing in (security key, passkey or phone)", "expiresAt": "2099-01-01T00:00:00.000Z"]
check(OwnerNotice(ownerRow)?.text == "Gaddi needs you on https://example.test: finish signing in (security key, passkey or phone)",
      "owner notice reads 'Gaddi needs you on <origin>: <reason>'")
for (label, change) in [("a URL path", ["origin": "https://example.test/u/2fa"]), ("a URL query", ["origin": "https://example.test?user=CANARY"]),
                        ("credentials in the origin", ["origin": "https://user:pw@example.test"]), ("a non-web scheme", ["origin": "file:///etc"]),
                        ("a multi-line reason", ["reason": "one\ntwo"]), ("an overlong reason", ["reason": String(repeating: "x", count: 121)]),
                        ("an approval-shaped id", ["id": "a1"]), ("an unsafe id", ["id": "own-a|b"]), ("an odd step", ["step": "pass word"]),
                        ("no expiry", ["expiresAt": "soon"])] as [(String, JSONObject)] {
    check(OwnerNotice(ownerRow.merging(change) { $1 }) == nil, "owner notice with \(label) is refused")
}
check(OwnerNotice(ownerRow.merging(["expiresAt": "2000-01-01T00:00:00.000Z"]) { $1 })?.expired == true, "an owner notice past its bound is expired")
check(SocketClient.socketPath == ProcessInfo.processInfo.environment["GADDI_SOCKET"], "GADDI_SOCKET overrides all defaults")
// Either home is disposable; the point is that the live broker's socket can never be named.
guard SocketClient.socketPath.contains("/tests/.state/") || SocketClient.socketPath.hasPrefix("/tmp/gaddi-test-")
else { diagnostic("FAIL isolated socket required"); exit(1) }
let client = SocketClient()
do {
    let result = try client.call("test.echo", ["text": "UTF-8 café\nline two"])
    check(result["text"] as? String == "UTF-8 café\nline two", "short RPC preserves Unicode and embedded newline")
} catch { diagnostic("FAIL echo: \(error)"); exit(1) }
for method in ["test.error", "test.wrong-id", "test.oversized", "test.eof"] {
    rejects("socket rejects \(method)") { _ = try client.call(method) }
}
print("== app protocol primitives: \(passed) passed, 0 failed")
