#pragma once

#include "json.hpp"
#include "terminal_auth.hpp"

#include <functional>
#include <set>
#include <string>
#include <string_view>

namespace nexting::linux_remote {

class TerminalWire {
 public:
  using Json = nlohmann::json;
  using Send = std::function<void(std::string_view channel, std::string_view bytes)>;
  using Emit = std::function<void(const char* type, const Json& request, Json fields)>;

  TerminalWire(bool host, std::string account, std::string hostId, std::string transport,
               Send send, Emit emit, std::function<void()> dropOutput, std::function<void()> fail);
  void stop();
  void fromPeer(std::string_view channel, std::string& bytes);
  void fromOwner(std::string_view type, const Json& message, const Json& request);
  static bool identifier(std::string_view value);

 private:
  void receiveAdmission(Json& header);
  void receiveHello(const Json& header);
  void startAdmission(const Json& message, const Json& request);
  void finishAdmission(const Json& message);
  void sendFrame(const Json& message);
  void validateContext(const Json& context) const;
  void setChallenge(const Json& header);
  void clearChallenge();
  bool challengeMatches(const Json& header) const;
  void submitAuthResponse(const Json& expected, std::string_view secret);
  void startPrompt(const Json& message);
  void receiveSecret(const Json& header, std::string_view payload);

  const bool host_;
  const std::string account_, hostId_, transport_;
  const Send send_;
  const Emit emit_;
  const std::function<void()> dropOutput_, fail_;
  TerminalAuth auth_;
  Json context_, challenge_;
  std::optional<std::uint64_t> challengeOsEpoch_;
  std::string admission_, activeProof_;
  std::set<std::string> seenChallenges_;
  bool admitted_ = false;
};

}  // namespace nexting::linux_remote
