#include "../src/capture_recovery.hpp"
#include <iostream>

using namespace nexting::capture_recovery;

int failures = 0, checks = 0;
void check(bool ok, const char* name) {
  ++checks;
  if (!ok) {
    ++failures;
    std::cerr << "FAIL " << name << '\n';
  }
}

void topologyChangeDebouncesAndRecovers() {
  Policy policy;
  policy.Reset(1000);
  check(policy.Evaluate({1100, false, true, true, true, true, 10}) == Action::None,
        "healthy capture takes no action");
  // Topology change arms a 250ms settle debounce first.
  check(policy.Evaluate({1200, true, true, true, true, true, 10}) == Action::None,
        "topology change waits settle window");
  check(policy.Evaluate({1449, true, true, true, true, true, 10}) == Action::None,
        "before settle deadline still waiting");
  check(policy.Evaluate({1450, true, true, true, true, true, 10}) == Action::Rebuild,
        "after settle window requests rebuild");
  check(policy.OnRebuildResult(1450, true) == Action::None, "first rebuild succeeds");
  check(policy.attempts() == 1 && policy.awaitingPostRebuildFrame(),
        "successful rebuild waits for fresh frame while keeping attempt count");
  // Once fresh frames arrive and stay healthy for kHealthyStableMs, attempts reset.
  check(policy.Evaluate({1600, false, true, true, true, true, 1}) == Action::None,
        "fresh frame clears post-rebuild wait");
  check(!policy.awaitingPostRebuildFrame(), "post-rebuild flag cleared on first frame");
  check(policy.Evaluate({6599, false, true, true, true, true, 1}) == Action::None,
        "before stability window attempts retained");
  check(policy.attempts() == 1, "attempts still 1 before 5s healthy");
  check(policy.Evaluate({6600, false, true, true, true, true, 1}) == Action::None,
        "static desktop after frame does not trigger stall");
  check(policy.attempts() == 0, "attempts reset after 5s stable");
}

void boundedRetriesReachFatal() {
  Policy policy;
  policy.Reset(0);
  // Capture error triggers 250ms -> 750ms -> 1500ms -> Fatal after 3 failures.
  check(policy.Evaluate({100, false, false, false, true, true, 5}) == Action::None,
        "capture error enters backoff");
  check(policy.Evaluate({350, false, false, false, true, true, 5}) == Action::Rebuild,
        "attempt 1 fires at +250ms");
  check(policy.OnRebuildResult(350, false) == Action::None, "failure 1 schedules attempt 2");
  check(policy.Evaluate({1099, false, false, false, true, true, 5}) == Action::None,
        "attempt 2 waits +750ms");
  check(policy.Evaluate({1100, false, false, false, true, true, 5}) == Action::Rebuild,
        "attempt 2 fires at +750ms");
  check(policy.OnRebuildResult(1100, false) == Action::None, "failure 2 schedules attempt 3");
  check(policy.Evaluate({2599, false, false, false, true, true, 5}) == Action::None,
        "attempt 3 waits +1500ms");
  check(policy.Evaluate({2600, false, false, false, true, true, 5}) == Action::Rebuild,
        "attempt 3 fires at +1500ms");
  check(policy.OnRebuildResult(2600, false) == Action::Fatal,
        "3rd consecutive failure is fatal");
  check(policy.Evaluate({5000, false, false, false, true, true, 5}) == Action::None,
        "fatal is emitted at most once");
}

void secureDesktopDoesNotBurnAttempts() {
  Policy policy;
  policy.Reset(0);
  // During UAC / lock screen (interactiveDesktop=false), capture stops are expected.
  for (int64_t t = 100; t <= 20000; t += 500) {
    check(policy.Evaluate({t, false, false, false, false, true, 12}) == Action::None,
          "non-interactive desktop pauses recovery");
  }
  check(policy.attempts() == 0, "no attempts burned on secure desktop");
  // Returning to interactive desktop with dead capturer triggers clean recovery.
  check(policy.Evaluate({21000, false, false, false, true, true, 12}) == Action::None,
        "returning to interactive desktop arms debounce");
  check(policy.Evaluate({21250, false, false, false, true, true, 12}) == Action::Rebuild,
        "returning to interactive desktop rebuilds dead capturer");
}

void postRebuildNoFrameTimesOutAndRecovers() {
  Policy policy;
  policy.Reset(0);
  check(policy.Evaluate({100, true, true, true, true, true, 5}) == Action::None, "arm");
  check(policy.Evaluate({350, true, true, true, true, true, 5}) == Action::Rebuild, "rebuild 1");
  check(policy.OnRebuildResult(350, true) == Action::None, "rebuild 1 started");
  // Even though capturer reports running, 0 frames for 5s is treated as stalled.
  check(policy.Evaluate({5349, false, true, true, true, true, 0}) == Action::None,
        "within post-rebuild grace window");
  check(policy.Evaluate({5350, false, true, true, true, true, 0}) == Action::None,
        "post-rebuild stall enters backoff (750ms for attempt 2)");
  check(policy.Evaluate({6100, false, true, true, true, true, 0}) == Action::Rebuild,
        "stalled rebuild triggers attempt 2");
  check(policy.OnRebuildResult(6100, true) == Action::None, "attempt 2 started");
  // Attempt 2 also stalls -> attempt 3 -> fails -> Fatal.
  check(policy.Evaluate({11100, false, true, true, true, true, 0}) == Action::None, "arm attempt 3");
  check(policy.Evaluate({12600, false, true, true, true, true, 0}) == Action::Rebuild, "attempt 3");
  check(policy.OnRebuildResult(12600, false) == Action::Fatal, "exhausted attempts become fatal");
}

void unconnectedZeroFramesDoesNotFalseTrip() {
  Policy policy;
  policy.Reset(0);
  check(policy.Evaluate({30000, false, true, true, true, false, 0}) == Action::None,
        "unconnected peer does not trip initial frame timeout");
  check(policy.Evaluate({30000, false, true, true, true, true, 0}) == Action::None,
        "connected peer with 0 frames after 8s arms debounce");
  check(policy.Evaluate({30250, false, true, true, true, true, 0}) == Action::Rebuild,
        "connected peer with 0 frames rebuilds");
}

int main() {
  topologyChangeDebouncesAndRecovers();
  boundedRetriesReachFatal();
  secureDesktopDoesNotBurnAttempts();
  postRebuildNoFrameTimesOutAndRecovers();
  unconnectedZeroFramesDoesNotFalseTrip();
  std::cout << checks << " checks; " << failures << " failures\n";
  return failures ? 1 : 0;
}
