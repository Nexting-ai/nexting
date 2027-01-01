import Foundation
import Testing

@testable import NextingRemoteProtocol

@Test
func dictationDraftPrefersNewestFullHypothesis() {
    var draft = RemoteDictationDraft()
    #expect(draft.displayText.isEmpty)
    draft.applyPartial(" 今天天气 ")
    #expect(draft.displayText == "今天天气")
    draft.applySentence(index: 0, text: "今天天气很好。")
    // A definite sentence that overtook its partial covers more speech.
    #expect(draft.displayText == "今天天气很好。")
    draft.applyPartial("今天天气很好。我们出去走走")
    #expect(draft.displayText == "今天天气很好。我们出去走走")
    draft.reset()
    #expect(draft.displayText.isEmpty && draft.sentences.isEmpty)
}

@Test
func dictationDraftOrdersSentencesAndReplacesByIndex() {
    var draft = RemoteDictationDraft()
    draft.applySentence(index: 1, text: "second one.")
    draft.applySentence(index: 0, text: "First one.")
    #expect(draft.committedText == "First one. second one.")
    draft.applySentence(index: 1, text: "Second one.")
    #expect(draft.committedText == "First one. Second one.")
    draft.applySentence(index: 1, text: "  ")
    draft.applySentence(index: -1, text: "ignored")
    #expect(draft.committedText == "First one.")
}

@Test
func dictationTextJoinsCJKWithoutSpacesAndLatinWithOne() {
    #expect(RemoteDictationText.join(["你好。", "世界"]) == "你好。世界")
    #expect(RemoteDictationText.join(["Hello.", "World"]) == "Hello. World")
    #expect(RemoteDictationText.join(["打开", "Safari"]) == "打开Safari")
    #expect(RemoteDictationText.join(["", "a", ""]) == "a")
}

@Test
func dictationTypedTextNeverPressesReturn() {
    #expect(RemoteDictationText.typedText("第一段。\n\n第二段。") == "第一段。第二段。")
    #expect(RemoteDictationText.typedText("First line.\r\nSecond line.\n") == "First line. Second line.")
    #expect(RemoteDictationText.typedText("  hi  ") == "hi")
    let folded = RemoteDictationText.typedText("a\nb\rc")
    #expect(folded == "a b c")
}

@Test
func dictationPolishKeepsOriginalUnlessTextReallyChanged() {
    let original = "嗯那个我们明天开会"
    #expect(RemoteDictationPolish.resolve(original: original, responseText: "我们明天开会。", changed: true)
        == ("我们明天开会。", true))
    #expect(RemoteDictationPolish.resolve(original: original, responseText: nil, changed: nil) == (original, false))
    #expect(RemoteDictationPolish.resolve(original: original, responseText: "  ", changed: true) == (original, false))
    #expect(RemoteDictationPolish.resolve(original: original, responseText: "别的", changed: false) == (original, false))
    #expect(RemoteDictationPolish.resolve(original: original, responseText: original, changed: true) == (original, false))
    #expect(RemoteDictationPolish.resolve(original: original, responseText: "我们明天开会。", changed: nil)
        == ("我们明天开会。", true))
}

@Test
func dictationRestoreDeletesOneBackspacePerGrapheme() {
    #expect(RemoteDictationRestore.deleteCount(typed: "你好👋🏽é") == 4)
    #expect(RemoteDictationRestore.deleteCount(typed: "") == 0)
    #expect(RemoteDictationRestore.canOffer(originalTyped: "嗯好的", insertedTyped: "好的。"))
    #expect(!RemoteDictationRestore.canOffer(originalTyped: "好的", insertedTyped: "好的"))
    #expect(!RemoteDictationRestore.canOffer(originalTyped: "", insertedTyped: "好的"))
    let long = String(repeating: "字", count: RemoteDictationLimits.maxRestoreGraphemes + 1)
    #expect(!RemoteDictationRestore.canOffer(originalTyped: "原话", insertedTyped: long))
}

@Test
func dictationPhaseBusyStatesBlockPressAndErrorsExit() {
    #expect(RemoteDictationPhase.idle.acceptsPress)
    #expect(RemoteDictationPhase.inserted(restorable: true).acceptsPress)
    #expect(RemoteDictationPhase.failed(.noSpeech).acceptsPress)
    #expect(!RemoteDictationPhase.listening.acceptsPress)
    #expect(!RemoteDictationPhase.recognizing.acceptsPress)
    #expect(!RemoteDictationPhase.polishing.acceptsPress)
    #expect(!RemoteDictationPhase.restoring.acceptsPress)

    #expect(RemoteDictationPhase.inserted(restorable: true).autoDismissSeconds == 4)
    #expect(RemoteDictationPhase.inserted(restorable: false).autoDismissSeconds == 1.5)
    #expect(RemoteDictationPhase.failed(.noSpeech).autoDismissSeconds == 3)
    #expect(RemoteDictationPhase.failed(.network).autoDismissSeconds == 4)
    #expect(RemoteDictationPhase.failed(.microphoneDenied).autoDismissSeconds == 6)
    // Recognized words that could not be typed never vanish on a timer.
    #expect(RemoteDictationPhase.failed(.notDelivered).autoDismissSeconds == nil)
    #expect(RemoteDictationPhase.recognizing.autoDismissSeconds == nil)
}

@Test
func dictationPolishSkipsFinalsUnderTwentyGraphemes() {
    #expect(RemoteDictationLimits.polishMinGraphemes == 20)
    #expect(!RemoteDictationPolish.shouldRequest("一二三四五六七八九十一二三四五六七八九"))
    #expect(RemoteDictationPolish.shouldRequest("一二三四五六七八九十一二三四五六七八九十"))
    // Mixed CJK/Latin, surrounding whitespace trimmed.
    #expect(!RemoteDictationPolish.shouldRequest("  我想 send 一个 email  "))
    #expect(RemoteDictationPolish.shouldRequest("I want to send an email"))
    // An emoji with a skin-tone modifier and a combining accent count once each.
    #expect(!RemoteDictationPolish.shouldRequest(String(repeating: "👍🏽", count: 19)))
    #expect(RemoteDictationPolish.shouldRequest(String(repeating: "e\u{0301}", count: 20)))
}

private func json(_ text: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
}

@Test
func dictationQuotaPromptMapsStreamCodes() {
    #expect(RemoteDictationQuotaPrompt.from(code: "dictation_quota_exhausted") == .freeUsedUp)
    #expect(RemoteDictationQuotaPrompt.from(code: "dictation_quota_exhausted", upgrade: true) == .freeUsedUp)
    #expect(RemoteDictationQuotaPrompt.from(code: "dictation_quota_exhausted", upgrade: false) == .usedUp)
    #expect(RemoteDictationQuotaPrompt.from(code: "dictation_daily_limit", upgrade: true) == .dailyLimit)
    // Older Cloud: used up, never an upgrade claim.
    #expect(RemoteDictationQuotaPrompt.from(code: "stt_usage_limit_reached") == .usedUp)
    #expect(RemoteDictationQuotaPrompt.from(code: "provider_error") == nil)
    #expect(RemoteDictationQuotaPrompt.freeUsedUp.offersUpgrade)
    #expect(!RemoteDictationQuotaPrompt.dailyLimit.offersUpgrade)
    #expect(!RemoteDictationQuotaPrompt.usedUp.offersUpgrade)
    #expect(RemoteDictationPhase.quota(.freeUsedUp).autoDismissSeconds == 8)
    #expect(RemoteDictationPhase.quota(.dailyLimit).autoDismissSeconds == 5)
    #expect(RemoteDictationPhase.quota(.usedUp).autoDismissSeconds == 5)
    #expect(RemoteDictationPhase.quota(.freeUsedUp).acceptsPress)
}

@Test
func dictationStreamQuotaDecodesQuotaAndErrorEvents() {
    let mid = json(#"{"type":"quota","code":"dictation_quota_exhausted","resetsAt":"2026-11-01T00:00:00+08:00","upgrade":true}"#)
    #expect(RemoteDictationStreamQuota.prompt(mid) == .freeUsedUp)
    #expect(RemoteDictationStreamQuota.prompt(json(#"{"type":"error","code":"dictation_daily_limit","upgrade":false}"#)) == .dailyLimit)
    #expect(RemoteDictationStreamQuota.prompt(json(#"{"type":"error","code":"stt_usage_limit_reached"}"#)) == .usedUp)
    #expect(RemoteDictationStreamQuota.prompt(json(#"{"type":"error","code":"transport_error"}"#)) == nil)
    #expect(RemoteDictationStreamQuota.prompt(json(#"{"type":"final","code":"dictation_quota_exhausted"}"#)) == nil)
    #expect(RemoteDictationStreamQuota.prompt(json(#"{"type":"quota"}"#)) == nil)
}

@Test
func dictationReadyMaxSecondsBecomesTakeCap() {
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready","maxSeconds":42}"#)) == 42)
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready","maxSeconds":12.5}"#)) == 12.5)
    // Never above the client cap; absent, zero, negative or non-numeric keeps the client cap.
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready","maxSeconds":900}"#)) == 300)
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready"}"#)) == nil)
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready","maxSeconds":0}"#)) == nil)
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready","maxSeconds":-5}"#)) == nil)
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready","maxSeconds":"60"}"#)) == nil)
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"ready","maxSeconds":true}"#)) == nil)
    #expect(RemoteDictationStreamQuota.takeCap(ready: json(#"{"type":"partial","maxSeconds":42}"#)) == nil)
}

@Test
func dictationQuotaRowFloorsMinutesAndHidesUnknownBodies() {
    #expect(RemoteDictationQuotaRow.minutes(remainingSeconds: 7_200) == 120)
    #expect(RemoteDictationQuotaRow.minutes(remainingSeconds: 119) == 1)
    #expect(RemoteDictationQuotaRow.minutes(remainingSeconds: 59) == 0)
    #expect(RemoteDictationQuotaRow.minutes(remainingSeconds: -3) == 0)
    let free = json(#"{"plan":"free","unlimited":false,"usedSeconds":3000,"limitSeconds":7200,"remainingSeconds":4199,"resetsAt":"2026-11-01T00:00:00+08:00"}"#)
    #expect(RemoteDictationQuotaRow.decode(free) == .free(minutesLeft: 69))
    #expect(RemoteDictationQuotaRow.decode(json(#"{"plan":"free","unlimited":false,"remainingSeconds":0}"#)) == .free(minutesLeft: 0))
    let pro = json(#"{"plan":"pro","unlimited":true,"usedSeconds":99999,"limitSeconds":null,"remainingSeconds":null,"resetsAt":null}"#)
    #expect(RemoteDictationQuotaRow.decode(pro) == .unlimited)
    #expect(RemoteDictationQuotaRow.decode(json(#"{"plan":"free","unlimited":false,"remainingSeconds":null}"#)) == nil)
    #expect(RemoteDictationQuotaRow.decode(json(#"{"plan":"team"}"#)) == nil)
    #expect(RemoteDictationQuotaRow.decode(json(#"{"error":"not_found"}"#)) == nil)
}
