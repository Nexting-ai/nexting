import Foundation
import Darwin
import OSAKit

func check(_ value: @autoclosure () -> Bool, _ message: String) {
    if !value() { fputs("FAIL: \(message)\n", stderr); exit(1) }
}
// Separate executable process owns the lock, then dies without finish().
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "hold" {
    let directory = URL(fileURLWithPath: CommandLine.arguments[2])
    let target = GhosttyAutomationAdmission.Target(pid: 300, seconds: 10, microseconds: 1)
    guard let lease = GhosttyAutomationAdmission.acquire(targets: [target], directory: directory, now: 0) else { exit(2) }
    FileHandle.standardOutput.write(Data("ready\n".utf8))
    _ = withExtendedLifetime(lease) { pause() }
    exit(0)
}
// Holds the lock for one in-flight operation, then exits (kernel releases flock).
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "hold-briefly" {
    let directory = URL(fileURLWithPath: CommandLine.arguments[2])
    let target = GhosttyAutomationAdmission.Target(pid: 300, seconds: 10, microseconds: 1)
    guard let lease = GhosttyAutomationAdmission.acquire(targets: [target], directory: directory, now: 0) else { exit(2) }
    FileHandle.standardOutput.write(Data("ready\n".utf8))
    _ = withExtendedLifetime(lease) { usleep(700_000) }
    exit(0)
}
let root = FileManager.default.temporaryDirectory.appendingPathComponent("ghostty-safety-\(UUID())")
defer { try? FileManager.default.removeItem(at: root) }
let a = GhosttyAutomationAdmission.Target(pid: 100, seconds: 10, microseconds: 1)
let reused = GhosttyAutomationAdmission.Target(pid: 100, seconds: 20, microseconds: 1)
let b = GhosttyAutomationAdmission.Target(pid: 200, seconds: 10, microseconds: 1)
func take(_ targets: [GhosttyAutomationAdmission.Target] = [a], _ now: Double = 0) -> GhosttyAutomationAdmission? {
    GhosttyAutomationAdmission.acquire(targets: targets, directory: root, now: now)
}
var first = take()
check(first != nil, "first admission")
check(take() == nil, "parallel request suppressed")
first = nil // Simulate helper death: no successful completion record.
check(take([a], 59) == nil, "abandoned operation survives process recreation")
var second = take([a], 60)
check(second != nil, "one delayed recovery")
second?.finish(.uncertain)
second = nil
check(take([a], 359) == nil, "second backoff")
var third = take([a], 360)
check(third != nil, "final recovery probe")
third?.finish(.uncertain)
third = nil
check(take([a], 360 + 1799) == nil, "exhausted generation waits 30 minutes before a probe")
check(take([a, b], 360 + 1799) == nil, "new instance cannot bypass hung existing instance")
var probe = take([a], 360 + 1800)
check(probe != nil, "exhausted generation is probed, not abandoned until restart")
probe?.finish(.uncertain)
probe = nil
check(take([a], 2160 + 3599) == nil, "failed probe doubles the wait")
probe = take([a], 2160 + 3600)
check(probe != nil, "second probe after doubled wait")
probe?.finish(.responsive)
probe = nil
let recovered = take([a], 5761)
check(recovered != nil, "responsive probe restores the full budget")
recovered?.finish(.responsive)
check(GhosttyAutomationAdmission.exhaustedProbeDelay(failedProbes: 50) == 86_400, "probe wait is capped at one day")
let observeRoot = root.appendingPathComponent("observation")
var observing: GhosttyAutomationAdmission?
for t in [6000.0, 6060, 6360] {
    observing = GhosttyAutomationAdmission.acquire(targets: [a], directory: observeRoot, now: t)
    check(observing != nil, "observation attempt admitted on its own schedule")
    observing?.finish(.uncertain)
    observing = nil
}
check(GhosttyAutomationAdmission.acquire(targets: [a], directory: observeRoot, now: 6400) == nil,
      "observation budget exhausted")
let sendAfterObservation = take([a], 6400)
check(sendAfterObservation != nil, "exhausted observation budget cannot lock out a send")
sendAfterObservation?.finish(.responsive)
check(GhosttyAutomationAdmission.observationDirectory != GhosttyAutomationAdmission.interactiveDirectory,
      "observation and send budgets are separate journals")
let fresh = take([reused], 1e12)
check(fresh != nil, "same PID with different kernel start is a new generation")
fresh?.finish(.responsive)
let healthy = take([b], 1000)
check(healthy != nil, "other terminal not poisoned by failed multi-target admission")
healthy?.finish(.responsive)
let healthyAgain = take([b], 1001)
check(healthyAgain != nil, "response clears failure budget")
healthyAgain?.finish(.notSent)
check(take([b], 1002) != nil, "permission decline without sending does not spend budget")
check(take([], 0) == nil, "missing app cannot be launched by admission")
let badRoot = root.appendingPathComponent("bad-root")
try Data("file".utf8).write(to: badRoot)
check(GhosttyAutomationAdmission.acquire(targets: [b], directory: badRoot, now: 0) == nil, "storage failure cannot bypass admission")
let c = GhosttyAutomationAdmission.Target(pid: 300, seconds: 10, microseconds: 1)
let child = Process()
child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
child.arguments = ["hold", root.path]
let ready = Pipe()
child.standardOutput = ready
try child.run()
check(!ready.fileHandleForReading.availableData.isEmpty, "subprocess acquired lock")
check(take([c], 1e12) == nil, "real second process cannot bypass lock even after deadline")
kill(child.processIdentifier, SIGKILL)
child.waitUntilExit()
check(take([c], 59) == nil, "SIGKILL cannot reset persisted attempt")
let afterCrash = take([c], 60)
check(afterCrash != nil, "kernel releases flock after crash")
afterCrash?.finish(.notSent)
check(take([c], 59) == nil, "permission decline preserves earlier uncertain attempt")
// A send queues briefly behind another process's in-flight operation.
let waitRoot = root.appendingPathComponent("lock-wait")
try FileManager.default.createDirectory(at: waitRoot, withIntermediateDirectories: true)
let holder = Process()
holder.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
holder.arguments = ["hold-briefly", waitRoot.path]
let holderReady = Pipe()
holder.standardOutput = holderReady
try holder.run()
check(!holderReady.fileHandleForReading.availableData.isEmpty, "holder acquired lock")
let waitStart = Date()
if case .busy = GhosttyAutomationAdmission.decide(targets: [c], directory: waitRoot, now: 1e12, lockWait: 0.2) {} else {
    check(false, "contention past the wait reports busy, not refused")
}
check(Date().timeIntervalSince(waitStart) >= 0.2, "send waited for the in-flight operation")
if case .admitted(let queued) = GhosttyAutomationAdmission.decide(targets: [c], directory: waitRoot, now: 1e12, lockWait: 3) {
    queued.finish(.responsive)
} else {
    check(false, "send admitted once the in-flight operation releases the lock")
}
holder.waitUntilExit()
let corrupt = root.appendingPathComponent("200-10-1")
// Observed in the field: a shorter record written over a longer one without
// the truncate (writer killed in between) left trailing bytes behind.
try Data(#"{"attempts":0,"retryAt":0}92652085.079091}"#.utf8).write(to: corrupt)
let corruptAt = try (FileManager.default.attributesOfItem(atPath: corrupt.path)[.modificationDate] as! Date)
    .timeIntervalSince1970
check(take([b], corruptAt + 299) == nil, "corrupt journal counts as a recent uncertain attempt")
var healed = take([b], corruptAt + 300)
check(healed != nil, "corrupt journal resumes the backoff schedule instead of refusing until restart")
healed?.finish(.responsive)
healed = nil
check(take([b], corruptAt + 301) != nil, "a responsive attempt restores a corrupt journal's full budget")
let sizes = try FileManager.default.contentsOfDirectory(atPath: root.path).compactMap { name -> Int? in
    var isDir: ObjCBool = false
    let path = root.appendingPathComponent(name).path
    guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue,
          name.range(of: #"^\d+-\d+-\d+$"#, options: .regularExpression) != nil else { return nil }
    return (try FileManager.default.attributesOfItem(atPath: path)[.size] as? Int)
}
check(!sizes.isEmpty && sizes.allSatisfy { $0 == GhosttyAutomationAdmission.recordLength },
      "every journal record has a fixed length, so no write can leave a stale tail")

final class Sender {
    var count = 0
    var status: OSErr = 0
    var mode: AESendMode = 0
    var ticks: Int32 = 0
}
let sender = Sender()
let fake: OSASendUPP = { _, _, mode, _, ticks, _, _, ref in
    let sender = Unmanaged<Sender>.fromOpaque(ref!).takeUnretainedValue()
    sender.count += 1
    sender.mode = mode
    sender.ticks = ticks
    return sender.status
}
let policy = GhosttyScriptSendPolicy(original: fake, context: Unmanaged.passUnretained(sender).toOpaque())
let context = Unmanaged.passUnretained(policy).toOpaque()
@MainActor func send() -> OSErr { GhosttyScriptSendPolicy.callback(nil, nil, AESendMode(kAEWaitReply), 0, -1, nil, nil, context) }
sender.status = OSErr(errAEEventNotPermitted)
check(send() == sender.status && !policy.uncertain && !policy.responded, "permission denial is not a successful response")
check(sender.mode & AESendMode(kAEDoNotPromptForUserConsent) != 0, "actual send suppresses TCC prompts")
check(sender.ticks == 120, "script cannot request infinite timeout")
sender.status = OSErr(errAETimeout)
check(send() == sender.status && policy.uncertain, "transport failure is retained")
let count = sender.count
check(send() == OSErr(errAETimeout) && sender.count == count, "caught timeout cannot send another event")
let js = GhosttyScriptExecution.run(source: "String(1 + 1)", javascript: true)
check(js.errorCode == nil && js.output == "2", "in-process JXA preserves text result")
let apple = GhosttyScriptExecution.run(source: "return \"hello\"", javascript: false)
check(apple.errorCode == nil && apple.output == "hello", "in-process AppleScript preserves text result")
let missingTab = GhosttyScriptExecution.run(source: "throw new Error(\"tab-not-found\")", javascript: true)
check(missingTab.errorToken == "tab-not-found", "preserves stable no-input failure sentinel")
let syntax = GhosttyScriptExecution.run(source: "const = ;", javascript: true)
check(syntax.errorCode != nil, "syntax failure cannot masquerade as empty success")
for name in ["JavaScript", "AppleScript"] {
    let instance = OSALanguageInstance(language: OSALanguage(forName: name)!)
    let trapped = Sender()
    trapped.status = OSErr(errAETimeout)
    let trapPolicy = GhosttyScriptSendPolicy(original: fake, context: Unmanaged.passUnretained(trapped).toOpaque())
    // Finder supplies a real dictionary. Fake transport rejects every event;
    // no request reaches Finder or the user's terminal.
    let source = name == "JavaScript"
        ? "const app = Application(\"Finder\"); try { app.windows(); } catch(e) {} try { app.windows(); } catch(e) {}"
        : "tell application \"Finder\"\ntry\ncount windows\nend try\ntry\ncount windows\nend try\nend tell"

    let script = OSAScript(source: source, from: nil, languageInstance: instance, using: [])
    let installed = OSASetSendProc(instance.componentInstance, GhosttyScriptSendPolicy.callback,
                                   Unmanaged.passUnretained(trapPolicy).toOpaque())
    check(installed == noErr, "language installs guarded send callback")
    var error: NSDictionary?
    _ = script.executeAndReturnError(&error)
    check(trapped.count == 1 && trapPolicy.uncertain, "\(name) catches cannot bypass installed send callback")
    OSASetSendProc(instance.componentInstance, nil, nil)
    withExtendedLifetime(trapPolicy) {}
}
// Liveness: a cooldown after one slow reply must not block a person's send
// when Ghostty answers; a wedged Ghostty still gets only a bounded few events.
let liveRoot = root.appendingPathComponent("liveness")
let lt = GhosttyAutomationAdmission.Target(pid: 400, seconds: 10, microseconds: 1)
func decideLive(_ now: Double, _ allow: Bool = true) -> GhosttyAutomationAdmission.Decision {
    GhosttyAutomationAdmission.decide(targets: [lt], directory: liveRoot, now: now, allowLiveness: allow)
}
if case .admitted(let slow) = decideLive(0) { slow.finish(.uncertain) } else { check(false, "first send admitted") }
if case .refused = decideLive(1, false) {} else { check(false, "cooldown still refuses without a liveness read") }
if case .liveness(let alive) = decideLive(1) {
    alive.finish(.responsive)
} else { check(false, "a person's send may check liveness during a cooldown") }
if case .admitted(let resumed) = decideLive(1.5, false) {
    resumed.finish(.responsive)
} else { check(false, "an answered liveness read restores the budget immediately") }
// Wedged: unanswered checks are spaced and capped.
if case .admitted(let wedged) = decideLive(100) { wedged.finish(.uncertain) } else { check(false, "admitted before wedge") }
var unanswered = 0
var clock = 101.0
while unanswered < GhosttyAutomationAdmission.livenessFailureCap {
    if case .liveness(let check) = decideLive(clock) { check.finish(.uncertain); unanswered += 1 }
    else { check(false, "liveness \(unanswered) admitted after the interval") }
    if case .refused = decideLive(clock + 1) {} else { check(false, "liveness reads are spaced by the interval") }
    clock += GhosttyAutomationAdmission.livenessInterval
    if clock > 150 { break }
}
check(unanswered == GhosttyAutomationAdmission.livenessFailureCap, "all capped liveness reads were spent")
if case .liveness = decideLive(clock) { check(false, "no liveness read beyond the cap while cooling") }
// The scheduled retry is an ordinary attempt; it must not refill the liveness count.
if case .admitted(let retry) = decideLive(160) { retry.finish(.uncertain) } else { check(false, "scheduled retry admitted") }
if case .refused = decideLive(170) {} else { check(false, "liveness count survives a later attempt journal") }
print("Ghostty liveness admission checks passed")
print("Ghostty admission and script safety checks passed")
