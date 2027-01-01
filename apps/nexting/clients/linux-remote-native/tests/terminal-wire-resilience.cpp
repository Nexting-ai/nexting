#include "../src/terminal.hpp"
#include "../../windows-remote-native/src/terminal_protocol.hpp"

#include <glib.h>

#include <cassert>
#include <cstdlib>
#include <iostream>
#include <string>
#include <utility>
#include <vector>

namespace {

using Json = nlohmann::json;
using nexting::linux_remote::TerminalWire;
using namespace nexting::terminal;

constexpr char kAccount[] = "resilience-account";
constexpr char kHost[] = "resilience-host";
constexpr char kTransport[] = "12345678-0000-4000-8000-0123456789ab";

Json makeContext() {
  return {
      {"accountId", kAccount},
      {"hostId", kHost},
      {"transportId", kTransport},
      {"controllerId", "resilience-controller"},
      {"managerEpoch", "epoch-1"},
      {"policyVersion", "1"},
      {"stopGeneration", "0"},
      {"scope", "terminal"},
  };
}

Json makeSignalBase(const std::string& requestId) {
  return {
      {"v", 1},
      {"requestId", requestId},
      {"hostId", kHost},
      {"transportId", kTransport},
      {"managerEpoch", "epoch-1"},
      {"policyVersion", "1"},
      {"stopGeneration", "0"},
  };
}

Json ownerEnvelope(const std::string& type, const std::string& requestId, Json extra) {
  extra.update({
      {"version", 1},
      {"type", type},
      {"requestId", requestId},
      {"accountId", kAccount},
      {"sessionId", kTransport},
      {"generation", "gen-1"},
  });
  return extra;
}

void testFastChallengeWithoutObserverFailsClosedUnsupported() {
  std::vector<std::pair<std::string, std::string>> wireSent;
  std::vector<std::pair<std::string, Json>> emitted;
  bool failed = false;

  TerminalWire host(
      true, kAccount, kHost, kTransport,
      [&](std::string_view channel, std::string_view bytes) { wireSent.emplace_back(channel, bytes); },
      [&](const char* type, const Json&, Json fields) { emitted.emplace_back(type, std::move(fields)); },
      [] {},
      [&] { failed = true; });

  // Admit session.
  auto admissionPacket = Encode({
      {"v", 1},
      {"type", "terminalAdmission"},
      {"requestId", "adm-1"},
      {"transportId", kTransport},
      {"hostId", kHost},
      {"ticket", "FIXTURE-TICKET"},
  });
  host.fromPeer(kControl, admissionPacket);
  host.fromOwner("peer.terminalAdmit",
                 ownerEnvelope("peer.terminalAdmit", "r1",
                               {{"admissionRequestId", "adm-1"}, {"context", makeContext()}}),
                 "r1");

  // Issue authChallenge immediately before any observer exists / is ready: must NOT throw or crash.
  const std::string expiresAt = std::to_string((g_get_real_time() / 1000) + 60000);
  auto challengeHeader = makeSignalBase("ch-req");
  challengeHeader["type"] = "authChallenge";
  challengeHeader["challengeId"] = "fast-challenge-1";
  challengeHeader["lockEpoch"] = "1";
  challengeHeader["expiresAt"] = expiresAt;
  challengeHeader["purpose"] = "access";
  const auto challengeBytes = Encode(challengeHeader);
  host.fromOwner("peer.terminalFrame",
                 ownerEnvelope("peer.terminalFrame", "r2",
                               {{"channel", kControl}, {"hex", Hex(challengeBytes)}}),
                 "r2");
  assert(!failed);

  // Submit a nativeAuthSubmit against that unready-observer challenge: must fail closed with "unsupported" and NOT crash.
  auto submitHeader = makeSignalBase("sub-1");
  submitHeader["type"] = "nativeAuthSubmit";
  submitHeader["challengeId"] = "fast-challenge-1";
  submitHeader["lockEpoch"] = "1";
  auto submitBytes = Encode(submitHeader, "SYNTHETIC-SECRET");
  emitted.clear();
  host.fromPeer(kControl, submitBytes);
  assert(!failed);

  bool sawUnsupported = false;
  for (const auto& [type, fields] : emitted) {
    if (type == "peer.terminalAuthResult") {
      assert(fields.at("challengeId") == "fast-challenge-1");
      assert(fields.at("outcome") == "unsupported");
      sawUnsupported = true;
    }
  }
  assert(sawUnsupported);
}

void testPromptFailureSendsAuthCancelInsteadOfCrashing() {
  // Ensure no GUI display or Wayland runtime socket can be touched if /usr/bin/zenity is present.
  unsetenv("DISPLAY");
  unsetenv("WAYLAND_DISPLAY");
  setenv("XDG_RUNTIME_DIR", "/nonexistent-nexting-runtime", 1);

  std::vector<std::pair<std::string, std::string>> wireSent;
  std::vector<std::pair<std::string, Json>> emitted;
  bool failed = false;

  TerminalWire controller(
      false, kAccount, kHost, kTransport,
      [&](std::string_view channel, std::string_view bytes) { wireSent.emplace_back(channel, bytes); },
      [&](const char* type, const Json&, Json fields) { emitted.emplace_back(type, std::move(fields)); },
      [] {},
      [&] { failed = true; });

  controller.fromOwner("peer.terminalAdmission",
                       ownerEnvelope("peer.terminalAdmission", "adm-2",
                                     {{"ticket", "FIXTURE-TICKET"}, {"context", makeContext()}}),
                       "adm-2");

  auto helloHeader = makeSignalBase("adm-2");
  helloHeader["type"] = "hello";
  helloHeader["capabilities"] = Json::array({"terminal.pty.v1", "session.terminalOnly.v1", "terminal.snapshot.xterm.v1"});
  auto helloBytes = Encode(helloHeader);
  controller.fromPeer(kControl, helloBytes);

  const std::string expiresAt = std::to_string((g_get_real_time() / 1000) + 60000);
  auto challengeHeader = makeSignalBase("ch-2");
  challengeHeader["type"] = "authChallenge";
  challengeHeader["challengeId"] = "prompt-fail-1";
  challengeHeader["lockEpoch"] = "1";
  challengeHeader["expiresAt"] = expiresAt;
  challengeHeader["purpose"] = "access";
  auto challengeBytes = Encode(challengeHeader);
  controller.fromPeer(kControl, challengeBytes);

  wireSent.clear();
  // First startPrompt either returns false immediately (no zenity) and emits authCancel,
  // or spawns zenity (so a synchronous second startPrompt hits auth_.prompt()==false -> authCancel).
  controller.fromOwner("peer.terminalChallenge",
                       ownerEnvelope("peer.terminalChallenge", "r3", {{"challengeId", "prompt-fail-1"}}),
                       "r3");
  if (wireSent.empty()) {
    controller.fromOwner("peer.terminalChallenge",
                         ownerEnvelope("peer.terminalChallenge", "r4", {{"challengeId", "prompt-fail-1"}}),
                         "r4");
  }
  assert(!failed);
  assert(wireSent.size() == 1);
  assert(wireSent[0].first == kControl);
  auto cancelFrame = Decode(wireSent[0].second, kControl);
  assert(cancelFrame.header.at("type") == "authCancel");
  assert(cancelFrame.header.at("challengeId") == "prompt-fail-1");
}

}  // namespace

int main() {
  testFastChallengeWithoutObserverFailsClosedUnsupported();
  testPromptFailureSendsAuthCancelInsteadOfCrashing();
  std::cout << "Linux terminal auth resilience checks passed (fast challenge fail-closed unsupported + prompt failure authCancel)\n";
  return 0;
}
