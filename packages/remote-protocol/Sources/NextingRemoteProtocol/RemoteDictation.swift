import Foundation

// Nexting 听写 in remote control — pure, platform-neutral policy.
//
// Hold the keyboard-header mic → cloud stream (`purpose: "dictation"`) →
// live draft bubble → release → final text → optional light polish →
// one `keyboard.text` commit to the computer → brief 「已输入」 with
// 「还原原话」 when polish changed the text.
//
// iOS uses these types directly; Android mirrors them 1:1 in Kotlin, so keep
// every rule here small, documented and free of UI or transport state.

public enum RemoteDictationLimits {
    /// Dictation cap requested from Cloud. An older server ends the stream
    /// at 60 s; the client then commits what it already recognized.
    public static let maxDurationSeconds: Double = 300
    /// `POST /api/v1/dictation/polish` budget. Slower = keep the original.
    public static let polishTimeoutSeconds: Double = 6
    /// Finals shorter than this many graphemes are committed as spoken
    /// without a polish request (Doubao IME uses the same floor; Cloud also
    /// short-circuits them).
    public static let polishMinGraphemes = 20
    /// 「已输入 · 还原原话」 stays this long when polish changed the text.
    public static let restoreWindowSeconds: Double = 4
    /// Plain 「已输入」 / 「已还原原话」 confirmation.
    public static let confirmationSeconds: Double = 1.5
    /// Longer typed text is not offered for restore: deleting it key by key
    /// would take too long and is too likely to hit the wrong field.
    public static let maxRestoreGraphemes = 1_000
    /// Backspace presses sent per batch before waiting for the input queue to
    /// drain (each press is a reliable key down + key up).
    public static let restoreBatchPresses = 16
}

/// Live draft from the dictation stream.
///
/// `partial` carries the provider's full current hypothesis. `sentence`
/// (index, text) carries a definite second-pass sentence and may be absent
/// on older servers. The newest full hypothesis normally wins; definite
/// sentences win only while they already cover more speech than the last
/// partial (a sentence event can overtake its partial).
public struct RemoteDictationDraft: Equatable, Sendable {
    public private(set) var hypothesis = ""
    public private(set) var sentences: [Int: String] = [:]

    public init() {}

    public mutating func reset() {
        hypothesis = ""
        sentences = [:]
    }

    public mutating func applyPartial(_ text: String) {
        hypothesis = text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public mutating func applySentence(index: Int, text: String) {
        guard index >= 0 else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            sentences.removeValue(forKey: index)
        } else {
            sentences[index] = trimmed
        }
    }

    /// Definite sentences in index order.
    public var committedText: String {
        RemoteDictationText.join(sentences.keys.sorted().compactMap { sentences[$0] })
    }

    public var displayText: String {
        let committed = committedText
        return committed.count > hypothesis.count ? committed : hypothesis
    }
}

public enum RemoteDictationText {
    /// Joins recognized pieces: no separator around CJK text, one space
    /// between Latin-script pieces.
    public static func join(_ parts: [String]) -> String {
        var result = ""
        for part in parts where !part.isEmpty {
            if let last = result.last, let first = part.first,
               !isCJK(last), !isCJK(first), !last.isWhitespace, !first.isWhitespace {
                result.append(" ")
            }
            result.append(part)
        }
        return result
    }

    /// Text actually typed on the computer. Line breaks are folded with the
    /// `join` rule: the controller cannot know whether Return in the focused
    /// field means newline or submit (terminals, chat boxes), so dictation
    /// never presses Return. Surrounding whitespace is trimmed.
    public static func typedText(_ text: String) -> String {
        let lines = text
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        return join(lines)
    }

    public static func isCJK(_ character: Character) -> Bool {
        guard let scalar = character.unicodeScalars.first?.value else { return false }
        switch scalar {
        case 0x3000...0x303F,  // CJK symbols and punctuation
             0x3040...0x30FF,  // Hiragana, Katakana
             0x3400...0x4DBF,  // CJK extension A
             0x4E00...0x9FFF,  // CJK unified ideographs
             0xAC00...0xD7AF,  // Hangul syllables
             0xF900...0xFAFF,  // CJK compatibility ideographs
             0xFF00...0xFFEF,  // Halfwidth and fullwidth forms
             0x20000...0x2FA1F:  // CJK extensions B–F, compatibility supplement
            return true
        default:
            return false
        }
    }
}

public enum RemoteDictationPolish {
    /// True when the trimmed final is long enough to be worth polishing.
    /// Counts graphemes (Swift `Character`), so CJK, Latin and emoji each
    /// count once.
    public static func shouldRequest(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).count
            >= RemoteDictationLimits.polishMinGraphemes
    }

    /// Resolves a polish response. Missing/empty text or `changed == false`
    /// keeps the original; `changed` is true only when the text differs.
    public static func resolve(
        original: String,
        responseText: String?,
        changed: Bool?
    ) -> (text: String, changed: Bool) {
        let polished = responseText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !polished.isEmpty, changed != false, polished != original else {
            return (original, false)
        }
        return (polished, true)
    }
}

public enum RemoteDictationRestore {
    /// Backspaces needed to remove `typed` from the computer: one per
    /// grapheme (what Delete removes in a text field).
    public static func deleteCount(typed: String) -> Int {
        typed.count
    }

    /// 「还原原话」 is offered only when polish actually changed what was
    /// typed and the typed text is short enough to delete reliably.
    public static func canOffer(originalTyped: String, insertedTyped: String) -> Bool {
        !originalTyped.isEmpty
            && originalTyped != insertedTyped
            && deleteCount(typed: insertedTyped) <= RemoteDictationLimits.maxRestoreGraphemes
    }
}

public enum RemoteDictationFailure: Equatable, Sendable {
    /// Permission denied in Settings → offer 「打开设置」.
    case microphoneDenied
    case microphoneUnavailable
    /// Empty recognition. Never leaves a 「识别中」 state behind.
    case noSpeech
    case network
    case auth
    case service
    /// Recognized but the computer link was gone; the words stay visible
    /// until the user dismisses them.
    case notDelivered
    case restoreFailed
}

public enum RemoteDictationPhase: Equatable, Sendable {
    case idle
    /// Finger down. Bubble: 「正在听…」 until the first cloud text.
    case listening
    /// Released, waiting for the final. Empty text shows no bubble.
    case recognizing
    case polishing
    /// Typed on the computer; `restorable` shows 「还原原话」.
    case inserted(restorable: Bool)
    case restoring
    case restored
    case failed(RemoteDictationFailure)
    /// Dictation time used up or paused; follows any 「已输入」 of the take.
    case quota(RemoteDictationQuotaPrompt)

    /// A new hold may start (replacing any confirmation or error).
    public var acceptsPress: Bool {
        switch self {
        case .listening, .recognizing, .polishing, .restoring: return false
        default: return true
        }
    }

    /// Seconds before the bubble exits by itself; nil = stays until an
    /// explicit dismiss (busy states end through their own events).
    public var autoDismissSeconds: Double? {
        switch self {
        case .inserted(let restorable):
            return restorable
                ? RemoteDictationLimits.restoreWindowSeconds
                : RemoteDictationLimits.confirmationSeconds
        case .restored:
            return RemoteDictationLimits.confirmationSeconds
        case .failed(let failure):
            switch failure {
            case .noSpeech, .microphoneUnavailable: return 3
            case .network, .auth, .service, .restoreFailed: return 4
            case .microphoneDenied: return 6
            case .notDelivered: return nil
            }
        case .quota(let prompt):
            return prompt.autoDismissSeconds
        case .idle, .listening, .recognizing, .polishing, .restoring:
            return nil
        }
    }
}

// MARK: - Dictation time (Pro unlimited; free 120 min per Beijing month)

/// What the bubble says when Cloud stops a take for dictation time.
public enum RemoteDictationQuotaPrompt: Equatable, Sendable {
    /// Free monthly time used up: 「升级 Pro 不限时长」 + 升级 (8 s).
    case freeUsedUp
    /// Pro fair-use daily ceiling: resumes tomorrow, never an upgrade (5 s).
    case dailyLimit
    /// Older Cloud (`stt_usage_limit_reached`) or `upgrade: false`: used up,
    /// without an upgrade claim (5 s).
    case usedUp

    public var offersUpgrade: Bool { self == .freeUsedUp }

    public var autoDismissSeconds: Double { self == .freeUsedUp ? 8 : 5 }

    /// Maps a stream `quota` / `error` code; nil = not a dictation-time code.
    public static func from(code: String, upgrade: Bool? = nil) -> RemoteDictationQuotaPrompt? {
        switch code {
        case "dictation_quota_exhausted": return upgrade == false ? .usedUp : .freeUsedUp
        case "dictation_daily_limit": return .dailyLimit
        case "stt_usage_limit_reached": return .usedUp
        default: return nil
        }
    }
}

/// Dictation-stream quota signals. Older Clouds send none of them; every
/// field is optional and malformed values are ignored.
public enum RemoteDictationStreamQuota {
    /// `{"type":"ready","maxSeconds":n}` → this take's cap in seconds:
    /// positive, finite, never above the client cap. nil keeps the client cap.
    public static func takeCap(ready object: [String: Any]) -> Double? {
        guard object["type"] as? String == "ready", let seconds = number(object["maxSeconds"]) else { return nil }
        return takeCap(maxSeconds: seconds)
    }

    public static func takeCap(maxSeconds: Double) -> Double? {
        guard maxSeconds.isFinite, maxSeconds > 0 else { return nil }
        return min(maxSeconds, RemoteDictationLimits.maxDurationSeconds)
    }

    /// `{"type":"quota"|"error","code":…,"upgrade":…}` → prompt; nil for any
    /// other event or code.
    public static func prompt(_ object: [String: Any]) -> RemoteDictationQuotaPrompt? {
        guard let type = object["type"] as? String, type == "quota" || type == "error",
              let code = object["code"] as? String
        else { return nil }
        return RemoteDictationQuotaPrompt.from(code: code, upgrade: object["upgrade"] as? Bool)
    }

    /// JSON number that is not a JSON boolean.
    static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        return number.doubleValue
    }
}

/// The one dictation-time row in the dictionary / speech settings. Pro never
/// shows its hidden daily ceiling.
public enum RemoteDictationQuotaRow: Equatable, Sendable {
    /// 「Pro · 听写不限时长」
    case unlimited
    /// 「本月剩余 n 分钟 · 升级 Pro 不限时长」; 0 → 「本月免费时长已用完」. Always 升级.
    case free(minutesLeft: Int)

    /// Whole minutes left, rounded down: 59 s reads as 0.
    public static func minutes(remainingSeconds: Double) -> Int {
        guard remainingSeconds.isFinite, remainingSeconds > 0 else { return 0 }
        return Int((remainingSeconds / 60).rounded(.down))
    }

    /// Decoded `GET /api/v1/dictation/quota`; nil hides the row.
    public static func from(plan: String?, unlimited: Bool?, remainingSeconds: Double?) -> RemoteDictationQuotaRow? {
        if unlimited == true || plan == "pro" { return .unlimited }
        guard plan == "free", let remainingSeconds else { return nil }
        return .free(minutesLeft: minutes(remainingSeconds: remainingSeconds))
    }

    public static func decode(_ object: [String: Any]) -> RemoteDictationQuotaRow? {
        from(
            plan: object["plan"] as? String,
            unlimited: object["unlimited"] as? Bool,
            remainingSeconds: RemoteDictationStreamQuota.number(object["remainingSeconds"])
        )
    }
}
