import Foundation
import OSAKit

/// Executes inside the disposable signed helper, never in the UI process. The
/// watchdog belongs to the helper; there is no osascript child left behind.
public enum GhosttyScriptExecution {
    /// One Apple Event that only asks Ghostty to answer: no input, no focus,
    /// no screen content. Used to tell a busy moment from a wedged process.
    public static let livenessSource = "Application(\"Ghostty\").terminals.id().length;"

    public struct Result {
        public let output: String
        public let errorCode: Int?
        public var errorToken: String? = nil
        public let outcome: GhosttyAutomationAdmission.Outcome
    }

    public static func run(source: String, javascript: Bool) -> Result {
        guard let language = OSALanguage(forName: javascript ? "JavaScript" : "AppleScript") else {
            return Result(output: "", errorCode: -1, outcome: .notSent)
        }
        let instance = OSALanguageInstance(language: language)
        let script = OSAScript(source: source, from: nil, languageInstance: instance, using: [])
        var original: OSASendUPP?
        var originalContext: UnsafeMutableRawPointer?
        guard OSAGetSendProc(instance.componentInstance, &original, &originalContext) == noErr else {
            return Result(output: "", errorCode: -1, outcome: .notSent)
        }
        let policy = GhosttyScriptSendPolicy(original: original ?? { event, reply, mode, priority, ticks, idle, filter, _ in
            AESend(event, reply, mode, priority, ticks, idle, filter)
        }, context: originalContext)
        let context = Unmanaged.passUnretained(policy).toOpaque()
        guard OSASetSendProc(instance.componentInstance, GhosttyScriptSendPolicy.callback, context) == noErr else {
            return Result(output: "", errorCode: -1, outcome: .notSent)
        }
        defer {
            OSASetSendProc(instance.componentInstance, original, originalContext)
            withExtendedLifetime(policy) {}
        }
        var error: NSDictionary?
        let value = script.executeAndReturnError(&error)
        let code = error.map { ($0[OSAScriptErrorNumberKey] as? NSNumber)?.intValue ?? -1 }
        // A script can catch an exception. The transport policy still remembers
        // the timeout and refuses any later sends from that script.
        let uncertain = policy.uncertain || code.map { [-1712, -609, -600, -1].contains($0) } == true
        let message = error?[OSAScriptErrorMessageKey] as? String ?? ""
        let token = uncertain ? nil : ["tab-not-found", "no-session-id"].first { message.contains($0) }
        return Result(output: value?.stringValue ?? "", errorCode: uncertain ? (code ?? -1712) : code,
                      errorToken: token, outcome: uncertain ? .uncertain : policy.responded ? .responsive : .notSent)
    }
}

final class GhosttyScriptSendPolicy {
    let original: OSASendUPP
    let context: UnsafeMutableRawPointer?
    var uncertain = false
    var responded = false

    init(original: @escaping OSASendUPP, context: UnsafeMutableRawPointer?) {
        self.original = original
        self.context = context
    }

    static let callback: OSASendUPP = { event, reply, mode, priority, ticks, idle, filter, ref in
        guard let ref else { return OSErr(errAEEventNotPermitted) }
        let policy = Unmanaged<GhosttyScriptSendPolicy>.fromOpaque(ref).takeUnretainedValue()
        guard !policy.uncertain else { return OSErr(errAETimeout) }
        // Permission can be revoked after preflight: suppress prompts on the
        // actual send too. A script's "with timeout" cannot extend this limit.
        let boundedTicks = ticks > 0 ? min(ticks, 120) : 120
        let quietMode = mode | AESendMode(kAEDoNotPromptForUserConsent)
        let status = policy.original(event, reply, quietMode, priority, boundedTicks, idle, filter, policy.context)
        var replyError: Int32 = 0
        if status == noErr, let reply {
            _ = AEGetParamPtr(reply, AEKeyword(keyErrorNumber), DescType(typeSInt32), nil,
                              &replyError, MemoryLayout<Int32>.size, nil)
        }
        let code = status == noErr ? Int(replyError) : Int(status)
        if [-1712, -609, -600].contains(code) {
            policy.uncertain = true
        } else if status == noErr {
            if ![-1743, -1744].contains(code) { policy.responded = true }
        } else if ![-1743, -1744, -1708, -1728, -1700].contains(code) {
            // Unknown transport failure must not replenish the receiver's budget.
            policy.uncertain = true
        }
        return status
    }
}
