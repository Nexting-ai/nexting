#include "pipewire_control.hpp"
#include "remote_mic_gate_policy.hpp"
#include "remote_mic_wire.hpp"

#include <cassert>
#include <cstdlib>
#include <iostream>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

using namespace nexting::remote_mic;
using namespace nexting::linux_remote;

namespace {

void testWireRoundTrip() {
  HelloMessage hello;
  hello.driverState = DriverState::Ready;
  hello.supportsHotkey = false;
  hello.locked = false;
  hello.consumersActive = true;
  hello.defaultInputIsNextingMic = true;
  hello.defaultInputAutoSwitched = true;
  hello.defaultInputBusy = false;

  const auto encHello = EncodeHello(hello);
  assert(encHello.has_value());
  assert((*encHello)[0] == kControlFrameTag);
  const auto decHello = DecodeFrame(encHello->data(), encHello->size());
  assert(decHello.kind == DecodedFrame::Kind::Hello);
  assert(decHello.hello == hello);

  // Verify explicit null encoding for activeTakeId & reason in mic.status.
  StatusMessage st;
  st.driverState = DriverState::Ready;
  st.gateState = GateState::Muted;
  st.defaultInputIsNextingMic = false;
  st.defaultInputAutoSwitched = false;
  st.defaultInputBusy = true;
  const auto encStatus = EncodeStatus(st);
  assert(encStatus.has_value());
  const std::string body(reinterpret_cast<const char*>(encStatus->data() + 1), encStatus->size() - 1);
  assert(body.find("\"activeTakeId\":null") != std::string::npos);
  assert(body.find("\"reason\":null") != std::string::npos);
  assert(body.find("\"defaultInputBusy\":true") != std::string::npos);

  const auto decStatus = DecodeFrame(encStatus->data(), encStatus->size());
  assert(decStatus.kind == DecodedFrame::Kind::Status);
  assert(decStatus.status == st);

  // 0x02 reserved audio clip tag must be Ignored (never fatal).
  const uint8_t clipFrame[] = {kReservedAudioTag, 0xAA, 0xBB};
  assert(DecodeFrame(clipFrame, sizeof(clipFrame)).kind == DecodedFrame::Kind::Ignored);

  // Unknown JSON message type must be Ignored.
  const std::string futureJson = std::string(1, static_cast<char>(kControlFrameTag)) +
                                 R"({"type":"mic.future.v2","v":1})";
  assert(DecodeFrame(reinterpret_cast<const uint8_t*>(futureJson.data()), futureJson.size()).kind ==
         DecodedFrame::Kind::Ignored);

  // Wrong version rejected.
  const std::string badVer = std::string(1, static_cast<char>(kControlFrameTag)) +
                             R"({"type":"mic.probe","v":2})";
  assert(DecodeFrame(reinterpret_cast<const uint8_t*>(badVer.data()), badVer.size()).kind ==
         DecodedFrame::Kind::Invalid);

  // Dangerous hotkeys rejected across macOS + Linux.
  assert((HotkeySpec{12, kModCommand, HotkeyMode::Hold, 0, 0}.IsDangerous()));          // Cmd+Q
  assert((HotkeySpec{53, kModCommand | kModOption, HotkeyMode::Hold, 0, 0}.IsDangerous())); // Cmd+Opt+Esc
  assert((HotkeySpec{118, kModOption, HotkeyMode::Hold, 0, 0}.IsDangerous()));          // Alt+F4
  assert((HotkeySpec{117, kModControl | kModOption, HotkeyMode::Hold, 0, 0}.IsDangerous())); // Ctrl+Alt+Del
  assert((HotkeySpec{37, kModCommand, HotkeyMode::Hold, 0, 0}.IsDangerous()));          // Super+L
  assert(!(HotkeySpec{61, kModOption, HotkeyMode::Hold, 80, 150}.IsDangerous()));       // Right Option
}

void testGatePolicy() {
  RemoteMicGatePolicy policy(DriverState::Ready, false, false, false);
  assert(!policy.isAudioGateOpen());
  assert(policy.gateState() == GateState::Muted);

  // Open take without hotkey.
  GateMessage openGate{"take-1", true, GateMode::Ptt, std::nullopt, std::nullopt};
  assert(policy.canAcceptOpenGate(openGate, std::nullopt));
  auto actions = policy.handleGate(openGate, std::nullopt, 10.0);
  assert(policy.isAudioGateOpen());
  assert(policy.activeTakeId() == std::optional<std::string>("take-1"));
  assert(actions.size() == 2);
  assert(actions[0].kind == RemoteMicGatePolicy::Action::Kind::OpenAudioGate);
  assert(actions[1].kind == RemoteMicGatePolicy::Action::Kind::EmitStatus);

  // Keepalive refreshes deadline; timeout at +3.0s forces muted with KeepaliveTimeout.
  assert(policy.handleKeepalive({"take-1", 1}, 12.0).empty());
  assert(policy.tick(14.5).empty());
  auto timeoutActions = policy.tick(15.1);
  assert(!policy.isAudioGateOpen());
  assert(policy.gateState() == GateState::Muted);
  assert(!timeoutActions.empty());
  assert(timeoutActions.back().status->reason == StopReason::KeepaliveTimeout);

  // Screen lock fails closed and unlock NEVER auto-reopens.
  (void)policy.handleGate({"take-2", true, GateMode::Latch, std::nullopt, std::nullopt}, std::nullopt, 20.0);
  assert(policy.isAudioGateOpen());
  auto lockActions = policy.onScreenLocked();
  assert(!policy.isAudioGateOpen());
  assert(policy.locked());
  assert(lockActions.back().status->reason == StopReason::ScreenLocked);
  assert(!policy.canAcceptOpenGate({"take-3", true, GateMode::Ptt, std::nullopt, std::nullopt}, std::nullopt));
  auto unlockActions = policy.onScreenUnlocked();
  assert(!policy.locked());
  assert(!policy.isAudioGateOpen());
  assert(unlockActions.size() == 1);

  // Host mute forces muted with reason=HostMuted.
  (void)policy.handleGate({"take-4", true, GateMode::Latch, std::nullopt, std::nullopt}, std::nullopt, 30.0);
  auto muteActions = policy.onHostMuted();
  assert(!policy.isAudioGateOpen());
  assert(muteActions.back().status->reason == StopReason::HostMuted);
}

void testDefaultInputPolicyAndPipeWireParser() {
  using Policy = RemoteMicDefaultInputPolicy;

  // Unified P1: unconditional auto-switch on speak start EVEN WHEN local physical mic is
  // actively recording (busy) AND/OR consumers are already attached!
  Policy::AutoSwitchInput busyIn;
  busyIn.driverState = DriverState::Ready;
  busyIn.defaultInputUID = "alsa_input.usb";
  busyIn.defaultInputName = "USB Microphone";
  busyIn.previousDefaultRunningSomewhere = true;
  busyIn.consumersActive = true;
  busyIn.autoSwitchEnabled = true;
  auto busyRes = Policy::EvaluateAutoSwitch(busyIn);
  assert(busyRes.shouldSwitch);
  assert(busyRes.previousUID == "alsa_input.usb");
  assert(busyRes.previousName == std::optional<std::string>("USB Microphone"));

  // Disabled setting skips auto-switch.
  Policy::AutoSwitchInput disabledIn = busyIn;
  disabledIn.autoSwitchEnabled = false;
  auto disabledRes = Policy::EvaluateAutoSwitch(disabledIn);
  assert(!disabledRes.shouldSwitch);
  assert(disabledRes.skipReason == Policy::SkipReason::AutoSwitchDisabled);

  // User already selected Nexting Mic manually -> do NOT claim ownership!
  Policy::AutoSwitchInput alreadyNextingIn;
  alreadyNextingIn.driverState = DriverState::Ready;
  alreadyNextingIn.defaultInputUID = kPublicNodeName;
  alreadyNextingIn.autoSwitchEnabled = true;
  auto alreadyNextingRes = Policy::EvaluateAutoSwitch(alreadyNextingIn);
  assert(!alreadyNextingRes.shouldSwitch);
  assert(alreadyNextingRes.skipReason == Policy::SkipReason::AlreadyNextingMic);

  // Already temporarily switched -> no duplicate switch or backup overwrite.
  Policy::AutoSwitchInput alreadySwitchedIn = busyIn;
  alreadySwitchedIn.alreadyTemporarilySwitched = true;
  auto alreadySwitchedRes = Policy::EvaluateAutoSwitch(alreadySwitchedIn);
  assert(!alreadySwitchedRes.shouldSwitch);
  assert(alreadySwitchedRes.skipReason == Policy::SkipReason::AlreadySwitched);

  // MakeHints never emits false busy warning in P1 (wire field kept false for compat).
  const auto hints = Policy::MakeHints(DriverState::Ready, "alsa_input.usb", false, true, false);
  assert(!hints.defaultInputIsNextingMic);
  assert(!hints.defaultInputAutoSwitched);
  assert(!hints.defaultInputBusy);
  const auto activeHints = Policy::MakeHints(DriverState::Ready, kPublicNodeName, true, true, true);
  assert(activeHints.defaultInputIsNextingMic);
  assert(activeHints.defaultInputAutoSwitched);
  assert(!activeHints.defaultInputBusy);

  // Headless auto_null allowed to auto-switch and restores via ClearConfiguredDefault.
  Policy::AutoSwitchInput headlessIn;
  headlessIn.driverState = DriverState::Ready;
  headlessIn.defaultInputUID = "auto_null";
  headlessIn.autoSwitchEnabled = true;
  auto headlessRes = Policy::EvaluateAutoSwitch(headlessIn);
  assert(headlessRes.shouldSwitch);
  assert(headlessRes.previousUID == "auto_null");

  DefaultInputBackup headlessBackup{1, "auto_null", "Dummy Output", "2026-12-17T00:00:00Z", "sess-1", 123, 456};
  auto restoreHeadless = Policy::EvaluateRestore(headlessBackup, "nexting-mic", "nexting-mic", false);
  assert(restoreHeadless.kind == Policy::RestoreDecision::Kind::ClearConfiguredDefault);

  // Non-clobber: user switched to 3rd USB headset -> must NOT restore!
  DefaultInputBackup usbBackup{1, "alsa_input.builtin", "Built-in Mic", "2026-12-17T00:00:00Z", "sess-1", 123, 456};
  auto nonClobber = Policy::EvaluateRestore(usbBackup, "alsa_input.headset", "alsa_input.headset", true);
  assert(nonClobber.kind == Policy::RestoreDecision::Kind::SkipDifferentDefault);

  // Crash recovery after nexting-mic vanished: defaultSource fell back to builtin,
  // but WirePlumber configuredDefault still says "nexting-mic" -> restores builtin!
  auto crashRecover = Policy::EvaluateRestore(usbBackup, "alsa_input.builtin", "nexting-mic", true);
  assert(crashRecover.kind == Policy::RestoreDecision::Kind::Restore);
  assert(crashRecover.previousUID == "alsa_input.builtin");

  // P1 ownership & cancellable 180 ms tail-restore grace state machine:
  RemoteMicDefaultInputOwnership ownership;
  // 1) Connected & muted: no ownership yet.
  assert(!ownership.temporarySwitchActive());
  assert(!ownership.shouldArmTailRestore());
  assert(!ownership.onSpeakEndNormal(1.0));

  // 2) Speak start -> needs auto-switch; after switch succeeds, ownedByAutoSwitch = true.
  assert(ownership.onSpeakStart());
  ownership.onAutoSwitchSucceeded();
  assert(ownership.ownedByAutoSwitch);
  assert(!ownership.manualOverridePinned);
  assert(ownership.temporarySwitchActive());

  // 3) Speak end -> arms 180 ms grace; before 180 ms does NOT restore; rapid re-press cancels grace!
  assert(ownership.onSpeakEndNormal(10.0));
  assert(ownership.tailRestorePending);
  assert(!ownership.shouldRestoreOnTick(10.100));
  // Rapid back-to-back PTT inside 180 ms cancels grace & keeps ownership with zero flap.
  assert(!ownership.onSpeakStart());  // already owned -> no redundant switch!
  assert(!ownership.tailRestorePending);
  assert(!ownership.shouldRestoreOnTick(10.500));

  // 4) Second take ends normally -> after 180 ms grace expires, restores cleanly.
  assert(ownership.onSpeakEndNormal(20.0));
  assert(!ownership.shouldRestoreOnTick(20.179));
  assert(ownership.shouldRestoreOnTick(20.180));
  ownership.clearOwnership();
  assert(!ownership.temporarySwitchActive());

  // 5) Immediate fail-closed restore (0 ms grace) on host_muted/screen_locked/keepalive_timeout,
  //    both while streaming and mid-grace!
  assert(ownership.onSpeakStart());
  ownership.onAutoSwitchSucceeded();
  assert(ownership.onSpeakEndNormal(30.0));  // mid-grace
  assert(ownership.onImmediateRestore(/*includeManualPin=*/false));
  assert(!ownership.tailRestorePending);
  ownership.clearOwnership();

  // 6) Manual pin (`switchDefaultInput`) stays pinned across speak end & host_muted/screen_locked,
  //    and restores on explicit manual restore or disconnect (`includeManualPin == true`).
  ownership.onManualPinSucceeded();
  assert(ownership.temporarySwitchActive());
  assert(!ownership.shouldArmTailRestore());
  assert(!ownership.onSpeakStart());          // already pinned
  assert(!ownership.onSpeakEndNormal(40.0));  // does NOT arm auto-restore while pinned!
  assert(!ownership.onImmediateRestore(/*includeManualPin=*/false));  // stays pinned on mute/lock
  assert(ownership.onImmediateRestore(/*includeManualPin=*/true));    // restores on manual restore/disconnect
  ownership.clearOwnership();

  // 7) After manual restore, next take auto-switches cleanly again (never permanently latched!).
  assert(ownership.onSpeakStart());
  ownership.onAutoSwitchSucceeded();
  assert(ownership.ownedByAutoSwitch);

  // 8) Promoting active auto-switch (or mid-grace) to manual pin cancels grace & keeps pinned.
  assert(ownership.onSpeakEndNormal(50.0));
  assert(ownership.tailRestorePending);
  ownership.onManualPinSucceeded();
  assert(!ownership.tailRestorePending);
  assert(!ownership.shouldRestoreOnTick(51.0));
  assert(!ownership.onImmediateRestore(/*includeManualPin=*/false));
  assert(ownership.onImmediateRestore(/*includeManualPin=*/true));
  ownership.clearOwnership();

  // PipeWire pw-dump JSON parsing: consumersActive + defaultInputBusy + self-PID exclusion.
  const std::string dumpJson = R"([
    {
      "id": 41,
      "type": "PipeWire:Interface:Metadata",
      "props": {"metadata.name": "default"},
      "metadata": [
        {"subject": 0, "key": "default.audio.source", "value": {"name": "alsa_input.usb"}},
        {"subject": 0, "key": "default.configured.audio.source", "value": {"name": "alsa_input.usb"}}
      ]
    },
    {
      "id": 50,
      "type": "PipeWire:Interface:Node",
      "info": {
        "state": "running",
        "props": {
          "media.class": "Audio/Source",
          "node.name": "alsa_input.usb",
          "node.description": "USB Microphone"
        }
      }
    },
    {
      "id": 52,
      "type": "PipeWire:Interface:Node",
      "info": {
        "state": "running",
        "props": {
          "media.class": "Audio/Source",
          "node.name": "nexting-mic",
          "node.description": "Nexting Mic"
        }
      }
    },
    {
      "id": 60,
      "type": "PipeWire:Interface:Node",
      "info": {
        "state": "running",
        "props": {
          "media.class": "Stream/Input/Audio",
          "node.name": "zoom-input",
          "application.process.id": 99999
        }
      }
    },
    {
      "id": 61,
      "type": "PipeWire:Interface:Node",
      "info": {
        "state": "running",
        "props": {
          "media.class": "Stream/Input/Audio",
          "node.name": "whisper-input",
          "application.process.id": 88888
        }
      }
    },
    {
      "id": 70,
      "type": "PipeWire:Interface:Link",
      "info": {"output-node-id": 50, "input-node-id": 60, "state": "active"}
    },
    {
      "id": 71,
      "type": "PipeWire:Interface:Link",
      "info": {"output-node-id": 52, "input-node-id": 61, "state": "active"}
    }
  ])";
  const auto snap = parsePipeWireDumpJson(dumpJson, 12345);
  assert(snap.reachable);
  assert(snap.nextingNodeId == std::optional<uint32_t>(52));
  assert(snap.defaultSourceName == "alsa_input.usb");
  assert(snap.defaultSourceDescription == "USB Microphone");
  assert(snap.consumersActive);
  assert(snap.defaultInputBusy);

  // If the only recording app on default mic is selfPid (99999), defaultInputBusy must be false!
  const auto snapSelf = parsePipeWireDumpJson(dumpJson, 99999);
  assert(!snapSelf.defaultInputBusy);
}

void testBackupPersistenceAndNoFollow() {
  char tmpl[] = "/tmp/nexting-vmic-test-XXXXXX";
  char* dir = mkdtemp(tmpl);
  assert(dir != nullptr);
  const std::string subDir = std::string(dir) + "/remote-host";
  const std::string path = subDir + "/default-input-backup.json";

  DefaultInputBackup rec;
  rec.previousDefaultInputUID = "alsa_input.test";
  rec.previousDefaultInputName = "Test Mic";
  rec.switchedAt = "2026-12-17T12:00:00Z";
  rec.sessionId = "00000000-0000-4000-8000-000000000001";
  rec.hostPid = getpid();
  rec.hostStartTicks = readLinuxProcessStartTicks(getpid()).value_or(0);

  assert(writeDefaultInputBackup(rec, path));
  struct stat st {};
  assert(lstat(path.c_str(), &st) == 0);
  assert((st.st_mode & 0777) == 0600);

  const auto loaded = readDefaultInputBackup(path);
  assert(loaded.has_value());
  assert(loaded->previousDefaultInputUID == rec.previousDefaultInputUID);
  assert(loaded->hostPid == rec.hostPid);
  assert(isLinuxProcessAlive(loaded->hostPid, loaded->hostStartTicks));
  assert(!isLinuxProcessAlive(loaded->hostPid, loaded->hostStartTicks + 999999));

  // Verify O_NOFOLLOW rejects symlinks on read!
  const std::string linkPath = subDir + "/symlink-backup.json";
  assert(symlink(path.c_str(), linkPath.c_str()) == 0);
  assert(!readDefaultInputBackup(linkPath).has_value());

  removeDefaultInputBackup(path);
  unlink(linkPath.c_str());
  rmdir(subDir.c_str());
  rmdir(dir);
}

}  // namespace

int main() {
  testWireRoundTrip();
  testGatePolicy();
  testDefaultInputPolicyAndPipeWireParser();
  testBackupPersistenceAndNoFollow();
  std::cout << "remote_mic_policy_test: ALL PASSED\n";
  return 0;
}
