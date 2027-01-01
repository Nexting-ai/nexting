#include <cstdio>
#include <string>

#include "../src/virtual_mic_protocol.hpp"

namespace {

using namespace nexting::virtual_mic;

int g_failures = 0;

void Expect(bool cond, const char *expr, int line) {
  if (!cond) {
    std::fprintf(stderr, "FAIL line %d: %s\n", line, expr);
    ++g_failures;
  }
}

#define EXPECT(expr) Expect((expr), #expr, __LINE__)

void TestWireCodecRoundTripAndPrAFields() {
  HelloMessage hello;
  hello.driverState = DriverState::Ready;
  hello.supportsHotkey = true;
  hello.locked = false;
  hello.consumersActive = true;
  hello.defaultInput.defaultInputIsNextingMic = true;
  hello.defaultInput.defaultInputAutoSwitched = true;
  hello.defaultInput.defaultInputBusy = false;

  const auto encodedHello = EncodeHello(hello);
  EXPECT(encodedHello.has_value());
  EXPECT(static_cast<uint8_t>(encodedHello->front()) == kControlFrameTag);
  const auto decodedHello = DecodeFrame(*encodedHello);
  EXPECT(decodedHello.has_value());
  EXPECT(decodedHello->kind == DecodedMessage::Kind::Hello);
  EXPECT(decodedHello->hello.driverState == DriverState::Ready);
  EXPECT(decodedHello->hello.consumersActive == true);
  EXPECT(decodedHello->hello.defaultInput.defaultInputIsNextingMic == true);
  EXPECT(decodedHello->hello.defaultInput.defaultInputAutoSwitched == true);
  EXPECT(decodedHello->hello.defaultInput.defaultInputBusy == false);

  StatusMessage st;
  st.driverState = DriverState::Ready;
  st.gateState = GateState::Muted;
  st.defaultInput.defaultInputIsNextingMic = false;
  st.defaultInput.defaultInputBusy = true;
  const auto encodedStatus = EncodeStatus(st);
  EXPECT(encodedStatus.has_value());
  // Wire contract requires explicit null for activeTakeId & reason.
  EXPECT(encodedStatus->find("\"activeTakeId\":null") != std::string::npos);
  EXPECT(encodedStatus->find("\"reason\":null") != std::string::npos);
  EXPECT(encodedStatus->find("\"defaultInputBusy\":true") != std::string::npos);
  EXPECT(encodedStatus->find("defaultInputAutoSwitched") == std::string::npos);

  const auto decodedStatus = DecodeFrame(*encodedStatus);
  EXPECT(decodedStatus.has_value());
  EXPECT(decodedStatus->kind == DecodedMessage::Kind::Status);
  EXPECT(!decodedStatus->status.activeTakeId.has_value());
  EXPECT(!decodedStatus->status.reason.has_value());
  EXPECT(decodedStatus->status.defaultInput.defaultInputBusy == true);
  EXPECT(
      !decodedStatus->status.defaultInput.defaultInputAutoSwitched.has_value());

  // Reserved 0x02 binary frame & unknown message type are safely ignored.
  const std::string reserved(1, static_cast<char>(kReservedAudioTag));
  const auto decodedReserved = DecodeFrame(reserved + "opus-payload");
  EXPECT(decodedReserved.has_value() &&
         decodedReserved->kind == DecodedMessage::Kind::Ignored);

  const std::string unknown =
      std::string(1, static_cast<char>(kControlFrameTag)) +
      "{\"type\":\"mic.future\",\"v\":1}";
  const auto decodedUnknown = DecodeFrame(unknown);
  EXPECT(decodedUnknown.has_value() &&
         decodedUnknown->kind == DecodedMessage::Kind::Ignored);

  // Oversized frame rejected.
  const std::string oversized(kMaxControlFrameBytes + 1u, 'x');
  EXPECT(!DecodeFrame(oversized).has_value());
}

void TestGatePolicyFailClosedAndChoreography() {
  GatePolicy policy(DriverState::Ready, false, false, true, 3.0);
  EXPECT(!policy.IsAudioGateOpen());

  // Dangerous Windows hotkeys (Alt+F4, Win+L, Ctrl+Alt+Del, Ctrl+Shift+Esc)
  // rejected.
  for (const HotkeySpec bad : {
           HotkeySpec{118, kModOptionAlt, HotkeyMode::Hold, 0, 0},
           HotkeySpec{37, kModCommandWin, HotkeyMode::Hold, 0, 0},
           HotkeySpec{117, static_cast<uint16_t>(kModControl | kModOptionAlt),
                      HotkeyMode::Hold, 0, 0},
           HotkeySpec{53, static_cast<uint16_t>(kModControl | kModShift),
                      HotkeyMode::Hold, 0, 0},
           HotkeySpec{12, kModCommandWin, HotkeyMode::Hold, 0, 0},
           HotkeySpec{63, 0, HotkeyMode::Hold, 0, 0},
       }) {
    GateMessage g{"take-bad", true, GateMode::Ptt, 42u, bad};
    const auto actions = policy.HandleGate(g, 42u, 10.0);
    EXPECT(actions.size() == 1u);
    EXPECT(actions[0].kind == GatePolicy::Action::Kind::EmitStatus);
    EXPECT(actions[0].status->reason == StopReason::HotkeyForbidden);
    EXPECT(!policy.IsAudioGateOpen());
  }

  // CanAcceptOpenGate rejects close, dangerous hotkeys, stale epoch,
  // supportsHotkey=false, locked host, or non-ready driver; accepts valid open.
  {
    const GateMessage closeGate{"take-c", false, GateMode::Ptt, std::nullopt,
                                std::nullopt};
    EXPECT(!policy.CanAcceptOpenGate(closeGate, 42u));

    const GateMessage goodNoHotkey{"take-ok", true, GateMode::Ptt, std::nullopt,
                                   std::nullopt};
    EXPECT(policy.CanAcceptOpenGate(goodNoHotkey, 42u));

    const GateMessage goodHotkey{
        "take-hk", true, GateMode::Ptt, 42u,
        HotkeySpec{49, kModControl, HotkeyMode::Hold, 50, 100}};
    EXPECT(policy.CanAcceptOpenGate(goodHotkey, 42u));
    EXPECT(!policy.CanAcceptOpenGate(goodHotkey, 99u));

    const GateMessage badHotkey{
        "take-bad", true, GateMode::Ptt, 42u,
        HotkeySpec{118, kModOptionAlt, HotkeyMode::Hold, 0, 0}};
    EXPECT(!policy.CanAcceptOpenGate(badHotkey, 42u));

    GatePolicy noHotkeyPolicy(DriverState::Ready, false, false, false, 3.0);
    EXPECT(!noHotkeyPolicy.CanAcceptOpenGate(goodHotkey, 42u));
    EXPECT(noHotkeyPolicy.CanAcceptOpenGate(goodNoHotkey, 42u));

    GatePolicy lockedPolicy(DriverState::Ready, true, false, true, 3.0);
    EXPECT(!lockedPolicy.CanAcceptOpenGate(goodNoHotkey, 42u));

    GatePolicy uninstalledPolicy(DriverState::NotInstalled, false, false, true,
                                 3.0);
    EXPECT(!uninstalledPolicy.CanAcceptOpenGate(goodNoHotkey, 42u));
  }

  // Wrong inputEpoch rejected.
  {
    GateMessage g{"take-epoch", true, GateMode::Ptt, 41u,
                  HotkeySpec{49, kModControl, HotkeyMode::Hold, 50, 100}};
    const auto actions = policy.HandleGate(g, 42u, 10.0);
    EXPECT(actions.size() == 1u &&
           actions[0].status->reason == StopReason::InputUnavailable);
  }

  // Valid hotkey open with preDelayMs=50 and postDelayMs=100.
  {
    GateMessage g{"take-1", true, GateMode::Ptt, 42u,
                  HotkeySpec{49, kModControl, HotkeyMode::Hold, 50, 100}};
    const auto a1 = policy.HandleGate(g, 42u, 10.0);
    EXPECT(a1.size() == 1u &&
           a1[0].kind == GatePolicy::Action::Kind::PressHotkey);
    EXPECT(!policy.IsAudioGateOpen());
    EXPECT(policy.CurrentPhase() == GatePolicy::Phase::ArmingHotkey);

    const auto a2 = policy.Tick(10.06);
    EXPECT(a2.size() == 2u &&
           a2[0].kind == GatePolicy::Action::Kind::OpenAudioGate);
    EXPECT(policy.IsAudioGateOpen());

    // Keepalive extends timeout.
    (void)policy.HandleKeepalive({"take-1", 1u}, 12.0);
    EXPECT(policy.Tick(14.5).empty());
    EXPECT(policy.IsAudioGateOpen());

    // Close enters tail drain -> audio closes immediately, hotkey releases
    // after 100 ms.
    const auto a3 = policy.HandleGate(
        {"take-1", false, GateMode::Ptt, std::nullopt, std::nullopt}, 42u,
        14.6);
    EXPECT(a3.size() == 2u &&
           a3[0].kind == GatePolicy::Action::Kind::CloseAudioGate &&
           a3[1].kind == GatePolicy::Action::Kind::FlushSilence);
    EXPECT(!policy.IsAudioGateOpen());
    EXPECT(policy.HotkeyHeld());

    const auto a4 = policy.Tick(14.71);
    EXPECT(a4.size() == 2u &&
           a4[0].kind == GatePolicy::Action::Kind::ReleaseHotkey);
    EXPECT(!policy.HotkeyHeld());
    EXPECT(policy.CurrentPhase() == GatePolicy::Phase::Muted);
  }

  // Keepalive timeout (> 3.0 s) forces fail-closed.
  {
    GateMessage g{"take-2", true, GateMode::Latch, std::nullopt, std::nullopt};
    (void)policy.HandleGate(g, 42u, 20.0);
    EXPECT(policy.IsAudioGateOpen());
    const auto timedOut = policy.Tick(23.1);
    EXPECT(!policy.IsAudioGateOpen());
    EXPECT(!timedOut.empty() &&
           timedOut.back().status->reason == StopReason::KeepaliveTimeout);
  }

  // Screen lock forces immediate mute; unlock never auto-reopens.
  {
    GateMessage g{"take-3", true, GateMode::Latch, std::nullopt, std::nullopt};
    (void)policy.HandleGate(g, 42u, 30.0);
    EXPECT(policy.IsAudioGateOpen());
    const auto locked = policy.OnScreenLocked();
    EXPECT(!policy.IsAudioGateOpen());
    EXPECT(!locked.empty() &&
           locked.back().status->reason == StopReason::ScreenLocked);
    const auto unlocked = policy.OnScreenUnlocked();
    EXPECT(!policy.IsAudioGateOpen());
    EXPECT(unlocked.size() == 1u && !unlocked[0].status->locked);
  }
}

void TestDefaultInputBackupAndNonClobberRestore() {
  DefaultInputBackupRecord rec;
  rec.previousRoles = {"usb-mic-1", "usb-mic-1", "headset-mic-2"};
  rec.previousDefaultInputName = "USB Condenser Mic";
  rec.switchedAtMs = 1765990000000LL;
  rec.sessionId = "11111111-2222-3333-4444-555555555555";
  rec.hostPid = 4242u;
  rec.hostCreateTime100ns = 133789000000000000ULL;

  const auto roundTrip = DefaultInputBackupRecord::FromJson(rec.ToJson());
  EXPECT(roundTrip.has_value());
  EXPECT(roundTrip->previousRoles.consoleId == "usb-mic-1");
  EXPECT(roundTrip->previousRoles.communicationsId == "headset-mic-2");
  EXPECT(roundTrip->hostPid == 4242u);
  EXPECT(roundTrip->hostCreateTime100ns == 133789000000000000ULL);

  // User manually changed communications role to a 3rd mic ("bt-mic-3") during
  // session: restore MUST restore console & multimedia, and MUST NOT clobber
  // communications!
  const DefaultInputRoleIds current{"nexting-mic-id", "nexting-mic-id",
                                    "bt-mic-3"};
  const RestorePlan plan =
      PlanNonClobberRestore(*roundTrip, current, "nexting-mic-id");
  EXPECT(plan.restoreConsoleId.has_value() &&
         *plan.restoreConsoleId == "usb-mic-1");
  EXPECT(plan.restoreMultimediaId.has_value() &&
         *plan.restoreMultimediaId == "usb-mic-1");
  EXPECT(!plan.restoreCommunicationsId.has_value());
}

void TestPerTakeSwitchPolicyP1() {
  using Action = PerTakeSwitchPolicy::SwitchAction;

  // (a) Connected & muted stays idle with zero ownership & no grace pending.
  {
    PerTakeSwitchPolicy sw(true);
    EXPECT(!sw.IsTemporarilyOwned());
    EXPECT(!sw.IsGracePending());
    EXPECT(sw.Tick(100.0) == Action::None);
  }

  // (b) Unconditional switch on accepted take (no busy gate), transient failure
  // retries cleanly on next take (no permanent latch), pre-selected Nexting Mic
  // does NOT claim ownership.
  {
    PerTakeSwitchPolicy sw(true);
    // Pre-selected Nexting Mic: never claims ownership.
    EXPECT(sw.OnTakeAccepted(true, true) == Action::None);
    EXPECT(!sw.IsTemporarilyOwned());

    // Normal take on USB mic -> switches; simulate transient COM failure.
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(false);
    EXPECT(!sw.IsTemporarilyOwned());

    // Next take retries cleanly (no permanent latch!).
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    EXPECT(sw.OwnedByAutoSwitch());
    EXPECT(sw.IsTemporarilyOwned());
  }

  // (c) Speak end after postDelay -> 180 ms grace -> auto-restore.
  {
    PerTakeSwitchPolicy sw(true);
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);

    sw.OnNormalSpeakEnded(10.0);
    EXPECT(sw.IsGracePending());
    EXPECT(sw.Tick(10.10) == Action::None);
    EXPECT(sw.IsTemporarilyOwned());
    EXPECT(sw.Tick(10.181) == Action::RestoreOriginal);
    EXPECT(!sw.IsTemporarilyOwned());
    EXPECT(!sw.IsGracePending());
  }

  // (d) Rapid back-to-back PTT inside 180 ms cancels grace with zero flap.
  {
    PerTakeSwitchPolicy sw(true);
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);

    sw.OnNormalSpeakEnded(20.0);
    EXPECT(sw.IsGracePending());
    // Re-press 80 ms later while still on Nexting Mic: cancels grace, no flap!
    EXPECT(sw.OnTakeAccepted(true, true) == Action::None);
    EXPECT(!sw.IsGracePending());
    EXPECT(sw.OwnedByAutoSwitch());
    EXPECT(sw.Tick(20.5) == Action::None);

    // Final release restores after 180 ms.
    sw.OnNormalSpeakEnded(21.0);
    EXPECT(sw.Tick(21.19) == Action::RestoreOriginal);
    EXPECT(!sw.IsTemporarilyOwned());
  }

  // (e) Manual override pin stays switched across releases & restores on manual
  // restore or disconnect; promoting active auto-switch avoids redundant flip.
  {
    PerTakeSwitchPolicy sw(true);
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    sw.OnNormalSpeakEnded(30.0);
    EXPECT(sw.IsGracePending());

    // Promote active auto-switch to manual pin -> cancels grace, no re-switch.
    EXPECT(sw.OnManualSwitchRequested(true) == Action::None);
    EXPECT(sw.ManualOverridePinned());
    EXPECT(!sw.OwnedByAutoSwitch());
    EXPECT(!sw.IsGracePending());

    // Speak end & non-disconnect fail-closed do NOT unpin manual override.
    sw.OnNormalSpeakEnded(31.0);
    EXPECT(!sw.IsGracePending());
    EXPECT(sw.Tick(35.0) == Action::None);
    EXPECT(sw.OnImmediateFailClosed(false) == Action::None);
    EXPECT(sw.ManualOverridePinned());

    // Manual restore restores immediately.
    EXPECT(sw.OnManualRestoreRequested() == Action::RestoreOriginal);
    EXPECT(!sw.IsTemporarilyOwned());

    // Fresh manual pin restores immediately on disconnect/quit.
    EXPECT(sw.OnManualSwitchRequested(false) == Action::SwitchToNexting);
    sw.ConfirmManualSwitchResult(true);
    EXPECT(sw.ManualOverridePinned());
    EXPECT(sw.OnImmediateFailClosed(true) == Action::RestoreOriginal);
    EXPECT(!sw.IsTemporarilyOwned());
  }

  // (f) 3rd-mic manual switch mid-take / mid-grace drops ownership without
  // clobbering, and next take switches cleanly from the 3rd mic.
  {
    PerTakeSwitchPolicy sw(true);
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    sw.OnNormalSpeakEnded(40.0);
    EXPECT(sw.IsGracePending());

    EXPECT(sw.OnObservedSystemDefault(false) == Action::DropOwnershipOnly);
    EXPECT(!sw.IsTemporarilyOwned());
    EXPECT(!sw.IsGracePending());
    EXPECT(sw.Tick(41.0) == Action::None);

    // Subsequent take switches cleanly from the 3rd mic.
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    EXPECT(sw.OwnedByAutoSwitch());
  }

  // (g) Immediate 0 ms fail-closed restore (host_muted, screen_locked,
  // keepalive_timeout, transport_lost, driver_io_error), including mid-grace.
  {
    PerTakeSwitchPolicy sw(true);
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    EXPECT(sw.OnImmediateFailClosed(false) == Action::RestoreOriginal);
    EXPECT(!sw.IsTemporarilyOwned());

    // Also cancels active 180 ms grace immediately at 0 ms.
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    sw.OnNormalSpeakEnded(50.0);
    EXPECT(sw.IsGracePending());
    EXPECT(sw.OnImmediateFailClosed(false) == Action::RestoreOriginal);
    EXPECT(!sw.IsGracePending());
    EXPECT(!sw.IsTemporarilyOwned());
  }

  // (h) Auto-switch disabled while a take is active still restores that take
  // cleanly and skips switching on future takes.
  {
    PerTakeSwitchPolicy sw(true);
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    sw.SetAutoSwitchEnabled(false);
    sw.OnNormalSpeakEnded(60.0);
    EXPECT(sw.Tick(60.2) == Action::RestoreOriginal);
    EXPECT(sw.OnTakeAccepted(true, false) == Action::None);
  }

  // (i) Rejected gate.open=true that force-closes an active take emits a
  // fail-closed stop reason and restores auto-switched input immediately (0ms).
  {
    GatePolicy gate(DriverState::Ready, false, false, true);
    PerTakeSwitchPolicy sw(true);

    GateMessage take1;
    take1.open = true;
    take1.mode = GateMode::Ptt;
    take1.takeId = "take-active";
    EXPECT(gate.CanAcceptOpenGate(take1, std::nullopt));
    EXPECT(sw.OnTakeAccepted(true, false) == Action::SwitchToNexting);
    sw.ConfirmAutoSwitchResult(true);
    (void)gate.HandleGate(take1, std::nullopt, 70.0);
    EXPECT(gate.CurrentPhase() == GatePolicy::Phase::Streaming);

    // Take 2 carries a dangerous hotkey -> rejected & force-closes take 1.
    GateMessage take2;
    take2.open = true;
    take2.mode = GateMode::Ptt;
    take2.takeId = "take-bad-hotkey";
    HotkeySpec bad;
    bad.keyCode = 12; // Cmd+Q
    bad.modifiers = kModCommandWin;
    bad.mode = HotkeyMode::Hold;
    take2.hotkey = bad;
    EXPECT(!gate.CanAcceptOpenGate(take2, std::nullopt));
    const auto actions = gate.HandleGate(take2, std::nullopt, 70.5);
    EXPECT(gate.CurrentPhase() == GatePolicy::Phase::Muted);
    bool failedClosed = false;
    for (const auto &act : actions) {
      if (act.kind == GatePolicy::Action::Kind::EmitStatus &&
          act.status.has_value() &&
          act.status->reason == StopReason::HotkeyForbidden) {
        failedClosed = true;
      }
    }
    EXPECT(failedClosed);
    EXPECT(sw.OnImmediateFailClosed(false) == Action::RestoreOriginal);
    EXPECT(!sw.IsTemporarilyOwned());
  }
}

} // namespace

int main() {
  TestWireCodecRoundTripAndPrAFields();
  TestGatePolicyFailClosedAndChoreography();
  TestDefaultInputBackupAndNonClobberRestore();
  TestPerTakeSwitchPolicyP1();
  if (g_failures != 0) {
    std::fprintf(stderr,
                 "Windows virtual mic unit tests FAILED (%d failures)\n",
                 g_failures);
    return 1;
  }
  std::puts("PASS: Windows virtual mic wire, gate policy & default-input "
            "restore tests");
  return 0;
}
