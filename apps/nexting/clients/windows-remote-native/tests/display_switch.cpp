#include "../src/display_switch.hpp"
#include <iostream>
#include <string>

using namespace nexting::display_switch;

namespace {
int failures = 0;
int checks = 0;

void check(bool ok, const char* name) {
  ++checks;
  if (!ok) {
    ++failures;
    std::cerr << "FAIL " << name << '\n';
  }
}

void parsingTests() {
  // Normal input events (even text containing literal "display.select") pass through as None.
  const auto keyMsg = ParseControlMessage(
      R"({"kind":"keyboard.key","sequence":1,"inputEpoch":7,"keyCode":0,"isDown":true,"modifiers":0,"pressedKeys":[],"pressedButtons":[]})");
  check(keyMsg.kind == MessageKind::None, "keyboard.key returns None");

  const auto textMsg = ParseControlMessage(
      R"({"kind":"keyboard.text","sequence":2,"inputEpoch":7,"text":"display.select display.presented","modifiers":0,"pressedKeys":[],"pressedButtons":[]})");
  check(textMsg.kind == MessageKind::None, "keyboard.text containing display.select returns None");

  // Valid display.select (bare numeric modifiers and legacy object modifiers).
  const auto sel1 = ParseControlMessage(
      R"({"kind":"display.select","sequence":10,"inputEpoch":7,"displayId":"65537","generation":"gen-1","modifiers":0,"pressedKeys":[],"pressedButtons":[]})");
  check(sel1.kind == MessageKind::DisplaySelect && sel1.sequence == 10 && sel1.epoch == 7 &&
            sel1.displayId == "65537" && sel1.generation == "gen-1",
        "valid display.select parsed");

  const auto sel2 = ParseControlMessage(
      R"({"kind":"display.select","sequence":11,"inputEpoch":7,"displayId":"\\\\.\\DISPLAY2","modifiers":{"rawValue":0},"pressedKeys":[],"pressedButtons":[]})");
  check(sel2.kind == MessageKind::DisplaySelect && sel2.displayId == "\\\\.\\DISPLAY2" &&
            !sel2.generation.has_value(),
        "valid display.select with legacy modifiers parsed");

  // Valid display.presented.
  const auto pres = ParseControlMessage(
      R"({"kind":"display.presented","sequence":12,"inputEpoch":7,"frameMarkerToken":4294967295,"modifiers":0,"pressedKeys":[],"pressedButtons":[]})");
  check(pres.kind == MessageKind::DisplayPresented && pres.sequence == 12 && pres.epoch == 7 &&
            pres.frameMarkerToken == 4294967295u,
        "valid display.presented parsed");

  // Invalid display.select cases.
  check(ParseControlMessage(R"({"kind":"display.select","sequence":1,"inputEpoch":7,"displayId":""})").kind ==
            MessageKind::Invalid,
        "empty displayId rejected");
  check(ParseControlMessage(R"({"kind":"display.select","sequence":1,"displayId":"2"})").kind ==
            MessageKind::Invalid,
        "missing inputEpoch rejected");
  check(ParseControlMessage(R"({"kind":"display.select","sequence":1,"inputEpoch":9007199254740992,"displayId":"2"})").kind ==
            MessageKind::Invalid,
        "epoch above safe integer rejected");
  check(ParseControlMessage(R"({"kind":"display.select","sequence":1,"inputEpoch":7,"displayId":")" +
                            std::string(257, 'a') + R"("})").kind == MessageKind::Invalid,
        "oversized displayId rejected");
  check(ParseControlMessage(R"({"kind":"display.select","kind":"display.select","sequence":1,"inputEpoch":7,"displayId":"2"})").kind ==
            MessageKind::Invalid,
        "duplicate keys rejected");

  // Invalid display.presented cases.
  check(ParseControlMessage(R"({"kind":"display.presented","sequence":1,"inputEpoch":7})").kind ==
            MessageKind::Invalid,
        "missing frameMarkerToken rejected");
  check(ParseControlMessage(R"({"kind":"display.presented","sequence":1,"inputEpoch":7,"frameMarkerToken":4294967296})").kind ==
            MessageKind::Invalid,
        "frameMarkerToken above uint32 max rejected");
  check(ParseControlMessage(R"({"kind":"display.presented","sequence":1,"inputEpoch":7,"frameMarkerToken":-1})").kind ==
            MessageKind::Invalid,
        "negative frameMarkerToken rejected");
}

void controllerLifecycleTests() {
  Controller ctrl(12345u);
  check(!ctrl.IsMarkerActive() && !ctrl.IsSwitchingFirstFrame(), "starts idle");

  const uint32_t t1 = ctrl.BeginSwitch("disp-2", "disp-1", 1000);
  check(t1 != 0u, "non-zero token");
  check(ctrl.IsSwitchingFirstFrame() && ctrl.IsMarkerActive() && ctrl.ActiveMarkerToken() == t1,
        "waiting first frame state");
  check(ctrl.TargetDisplayId() == "disp-2" && ctrl.PreviousDisplayId() == "disp-1",
        "tracks target and previous display");

  // Wrong token ignored; display.presented before first frame ignored.
  check(!ctrl.OnFirstMarkedFramePushed(t1 ^ 1u, 1050), "wrong token push ignored");
  check(!ctrl.OnDisplayPresented(t1), "display.presented ignored before first frame pushed");
  check(ctrl.Tick(6999) == Controller::TickAction::None, "no timeout before 6000ms");

  check(ctrl.OnFirstMarkedFramePushed(t1, 1200), "first marked frame accepted");
  check(!ctrl.IsSwitchingFirstFrame() && ctrl.IsMarkerActive() && ctrl.ActiveMarkerToken() == t1,
        "moves to awaiting presented");
  check(!ctrl.OnDisplayPresented(t1 ^ 1u), "mismatched presented token ignored");
  check(ctrl.OnDisplayPresented(t1), "matching presented token completes switch");
  check(!ctrl.IsMarkerActive() && !ctrl.ActiveMarkerToken().has_value(), "returns to idle");

  // First-frame 6s timeout preserves previousDisplayId for rollback.
  const uint32_t t2 = ctrl.BeginSwitch("disp-3", "disp-2", 10000);
  check(t2 != 0u && t2 != t1, "consecutive tokens distinct");
  check(ctrl.Tick(15999) == Controller::TickAction::None, "before 6s deadline");
  check(ctrl.Tick(16000) == Controller::TickAction::FirstFrameTimedOut, "6s first-frame timeout fires");
  check(!ctrl.IsMarkerActive() && ctrl.PreviousDisplayId() == "disp-2",
        "rollback target retained after timeout");

  // 45s marker expiry when controller never sends display.presented.
  const uint32_t t3 = ctrl.BeginSwitch("disp-2", "disp-1", 20000);
  check(ctrl.OnFirstMarkedFramePushed(t3, 20100), "first frame pushed");
  check(ctrl.Tick(65099) == Controller::TickAction::None, "before 45s expiry");
  check(ctrl.Tick(65100) == Controller::TickAction::MarkerExpired, "45s expiry fires");
  check(!ctrl.IsMarkerActive(), "marker cleared on expiry");

  // Superseding switch invalidates previous token.
  const uint32_t t4 = ctrl.BeginSwitch("disp-2", "disp-1", 70000);
  check(ctrl.OnFirstMarkedFramePushed(t4, 70050), "t4 pushed");
  const uint32_t t5 = ctrl.BeginSwitch("disp-1", "disp-2", 70100);
  check(t5 != t4, "superseding token distinct");
  check(!ctrl.OnDisplayPresented(t4), "superseded token cannot clear newer switch");
  check(ctrl.OnFirstMarkedFramePushed(t5, 70150) && ctrl.OnDisplayPresented(t5),
        "superseding switch completes cleanly");
}
}  // namespace

int main() {
  parsingTests();
  controllerLifecycleTests();
  std::cout << checks << " checks; " << failures << " failures\n";
  return failures ? 1 : 0;
}
