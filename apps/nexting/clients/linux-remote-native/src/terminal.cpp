#include "terminal.hpp"

#include "../../windows-remote-native/src/terminal_protocol.hpp"

#include <glib.h>
#include <algorithm>
#include <charconv>

namespace nexting::linux_remote {
namespace {

using namespace nexting::terminal;

bool asciiAlnum(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
}

constexpr const char* kContextFields[] = {
    "hostId", "transportId", "managerEpoch", "policyVersion", "stopGeneration",
};

Json makeHello(const Json& context, const std::string& requestId) {
  Json hello = {{"v", 1}, {"type", "hello"}, {"requestId", requestId}, {"capabilities", Json::array({
      "terminal.pty.v1", "session.terminalOnly.v1", "terminal.snapshot.xterm.v1"})}};
  for (const auto* key : kContextFields) hello[key] = context.at(key);
  return hello;
}

bool unexpired(const Json& header) {
  const auto& text = header.at("expiresAt").get_ref<const std::string&>();
  std::uint64_t expiry = 0;
  const auto end = text.data() + text.size();
  const auto status = std::from_chars(text.data(), end, expiry);
  return status.ec == std::errc{} && status.ptr == end &&
      expiry > static_cast<std::uint64_t>(g_get_real_time() / 1000);
}

void wipeTicket(Json& header) {
  if (header.contains("ticket") && header.at("ticket").is_string()) {
    Wipe(header.at("ticket").get_ref<std::string&>());
  }
}

}  // namespace

TerminalWire::TerminalWire(bool host, std::string account, std::string hostId, std::string transport,
                           Send send, Emit emit, std::function<void()> dropOutput, std::function<void()> fail)
    : host_(host), account_(std::move(account)), hostId_(std::move(hostId)),
      transport_(std::move(transport)), send_(std::move(send)), emit_(std::move(emit)),
      dropOutput_(std::move(dropOutput)), fail_(std::move(fail)), auth_(host) {
  Check(identifier(account_) && identifier(hostId_) && identifier(transport_));
}

bool TerminalWire::identifier(std::string_view value) {
  return !value.empty() && value.size() <= 128 && asciiAlnum(value.front()) &&
      std::all_of(value.begin(), value.end(), [](char c) {
        return asciiAlnum(c) || c == '_' || c == '-' || c == '.' || c == ':';
      });
}

void TerminalWire::validateContext(const Json& context) const {
  Check(context.is_object() && context.size() == 8);
  Check(context.at("accountId") == account_ && context.at("hostId") == hostId_ &&
        context.at("transportId") == transport_ && context.at("scope") == "terminal");
  Check(context.at("controllerId").is_string() && identifier(context.at("controllerId").get_ref<const std::string&>()));
  Validate(makeHello(context, "context"));
}

void TerminalWire::fromOwner(std::string_view type, const Json& message, const Json& request) {
  if (type == "peer.terminalAdmission") startAdmission(message, request);
  else if (type == "peer.terminalAdmit") finishAdmission(message);
  else if (type == "peer.terminalFrame") sendFrame(message);
  else if (type == "peer.terminalChallenge") startPrompt(message);
  else Check(false);
  emit_("peer.terminalAccepted", request, Json::object());
}

void TerminalWire::startAdmission(const Json& message, const Json& request) {
  Check(!host_ && admission_.empty() && message.size() == 8);
  validateContext(message.at("context"));
  context_ = message.at("context");
  admission_ = request.get<std::string>();
  Json header = {{"v", 1}, {"type", "terminalAdmission"}, {"requestId", admission_},
                 {"transportId", transport_}, {"hostId", hostId_}, {"ticket", message.at("ticket")}};
  try {
    auto binary = Encode(header);
    WipeOnExit secret{binary};
    send_(kControl, binary);
  } catch (...) {
    wipeTicket(header);
    throw;
  }
  wipeTicket(header);
}

void TerminalWire::finishAdmission(const Json& message) {
  Check(host_ && !admission_.empty() && !admitted_ && message.size() == 8 &&
        message.at("admissionRequestId") == admission_);
  validateContext(message.at("context"));
  context_ = message.at("context");
  send_(kControl, Encode(makeHello(context_, admission_)));
  admitted_ = true;
}

void TerminalWire::sendFrame(const Json& message) {
  Check(admitted_ && message.size() == 8 && message.at("channel").is_string() && message.at("hex").is_string());
  const auto& channel = message.at("channel").get_ref<const std::string&>();
  const auto& raw = message.at("hex").get_ref<const std::string&>();
  auto bytes = Unhex(raw);
  WipeOnExit wipe{bytes};
  auto frame = Decode(bytes, channel);
  const auto& kind = frame.header.at("type").get_ref<const std::string&>();
  // Never let an application frame carry a native-only credential.
  Check(kind != "terminalAdmission" && kind != "nativeAuthSubmit");
  Context(frame.header, context_);
  Check(kind == "hello" || kind == "error" || ControllerType(kind) == !host_);
  if (kind == "authChallenge") setChallenge(frame.header);
  if (kind == "accessSuspended" || kind == "authResult" ||
      (kind == "authCancel" && challengeMatches(frame.header))) clearChallenge();
  if (kind == "accessSuspended") dropOutput_();
  send_(channel, bytes);
}

void TerminalWire::receiveAdmission(Json& header) {
  auto& ticket = header.at("ticket").get_ref<std::string&>();
  WipeOnExit wipe{ticket};
  Check(host_ && admission_.empty() && header.at("hostId") == hostId_ && header.at("transportId") == transport_);
  admission_ = header.at("requestId").get<std::string>();
  emit_("peer.terminalAdmission", nullptr, {{"admissionRequestId", admission_}, {"hostId", hostId_},
        {"transportId", transport_}, {"ticket", ticket}});
}

void TerminalWire::receiveHello(const Json& header) {
  Check(!host_ && !admission_.empty() && header.at("type") == "hello" && header.at("requestId") == admission_);
  Context(header, context_);
  admitted_ = true;
  emit_("peer.terminalAdmitted", nullptr, {{"context", context_}});
}

void TerminalWire::fromPeer(std::string_view channel, std::string& bytes) {
  WipeOnExit wipe{bytes};
  auto frame = Decode(bytes, channel);
  const auto& kind = frame.header.at("type").get_ref<const std::string&>();
  if (kind == "terminalAdmission") {
    receiveAdmission(frame.header);
    return;
  }
  if (!admitted_) receiveHello(frame.header);
  Context(frame.header, context_);
  Check(kind == "hello" || kind == "error" || ControllerType(kind) == host_);
  if (kind == "nativeAuthSubmit") {
    receiveSecret(frame.header, frame.payload);
    return;
  }
  if (kind == "authChallenge") setChallenge(frame.header);
  if (kind == "accessSuspended" || kind == "authResult" ||
      (kind == "authCancel" && challengeMatches(frame.header))) {
    clearChallenge();
  }
  emit_("peer.terminalFrame", nullptr, {{"channel", channel}, {"hex", Hex(bytes)}});
}

void TerminalWire::setChallenge(const Json& header) {
  Check(unexpired(header) && seenChallenges_.size() < 1024 &&
        seenChallenges_.insert(header.at("challengeId").get<std::string>()).second);
  clearChallenge();
  if (host_) {
    // Capture the observer epoch if available; an unready/missing observer fails
    // closed as "unsupported" in receiveSecret() rather than crashing the peer.
    challengeOsEpoch_ = auth_.observation();
  }
  challenge_ = header;
}

void TerminalWire::clearChallenge() {
  challenge_ = nullptr;
  challengeOsEpoch_.reset();
  activeProof_.clear();
  auth_.cancel();
}

bool TerminalWire::challengeMatches(const Json& header) const {
  return (!challenge_.is_null() && header.at("challengeId") == challenge_.at("challengeId")) ||
      (!activeProof_.empty() && header.at("challengeId") == activeProof_);
}

void TerminalWire::stop() { clearChallenge(); }

void TerminalWire::submitAuthResponse(const Json& expected, std::string_view secret) {
  auto header = expected;
  header.erase("expiresAt");
  header.erase("purpose");
  header.erase("ptyId");
  header.erase("expectedAttachEpoch");
  if (secret.empty()) header.erase("lockEpoch");
  header["type"] = secret.empty() ? "authCancel" : "nativeAuthSubmit";
  std::unique_ptr<gchar, decltype(&g_free)> id(g_uuid_string_random(), g_free);
  header["requestId"] = id.get();
  auto bytes = Encode(header, secret);
  WipeOnExit wipe{bytes};
  clearChallenge();
  send_(kControl, bytes);
}

void TerminalWire::startPrompt(const Json& request) {
  Check(!host_ && admitted_ && !challenge_.is_null() && request.size() == 7 &&
        request.at("challengeId") == challenge_.at("challengeId") && unexpired(challenge_));
  const auto expected = challenge_;
  if (!auth_.prompt([this, expected](std::string_view secret) {
    try {
      if (challenge_ != expected || !unexpired(expected)) return;
      submitAuthResponse(expected, secret);
    } catch (const std::exception&) { fail_(); }
  })) {
    submitAuthResponse(expected, {});
  }
}

void TerminalWire::receiveSecret(const Json& header, std::string_view secret) {
  Check(host_ && !challenge_.is_null() && unexpired(challenge_) &&
        header.at("challengeId") == challenge_.at("challengeId") &&
        header.at("lockEpoch") == challenge_.at("lockEpoch"));
  const auto expected = challenge_;
  const auto expectedEpoch = challengeOsEpoch_;
  challenge_ = nullptr;  // Consume before starting PAM. The same challenge cannot dispatch twice.
  challengeOsEpoch_.reset();
  const auto currentEpoch = auth_.observation();
  if (!expectedEpoch.has_value() || !currentEpoch.has_value()) {
    emit_("peer.terminalAuthResult", nullptr,
          {{"challengeId", expected.at("challengeId")}, {"outcome", "unsupported"}});
    return;
  }
  if (*currentEpoch != *expectedEpoch) {
    emit_("peer.terminalAuthResult", nullptr,
          {{"challengeId", expected.at("challengeId")}, {"outcome", "invalid"}});
    return;
  }
  activeProof_ = expected.at("challengeId").get<std::string>();
  auto result = [this, expected, epoch = *expectedEpoch](std::string_view outcome) {
    try {
      if (activeProof_ != expected.at("challengeId")) return;
      activeProof_.clear();
      if (!unexpired(expected)) return;
      if (auth_.observation() != epoch) outcome = "invalid";
      emit_("peer.terminalAuthResult", nullptr, {{"challengeId", expected.at("challengeId")}, {"outcome", outcome}});
    } catch (const std::exception&) { fail_(); }
  };
  if (!auth_.verify(secret, result)) result("unsupported");
}

}  // namespace nexting::linux_remote
