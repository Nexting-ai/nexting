#pragma once

#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

namespace nexting::linux_remote {

struct TerminalAuthCapabilities {
  bool host;
  bool controller;
};

TerminalAuthCapabilities terminalAuthCapabilities();

class TerminalAuth {
 public:
  using PromptResult = std::function<void(std::string_view)>;
  using VerifyResult = std::function<void(std::string_view)>;

  explicit TerminalAuth(bool host);
  ~TerminalAuth();
  std::optional<std::uint64_t> observation() const;
  bool prompt(PromptResult result);
  bool verify(std::string_view secret, VerifyResult result);
  void cancel();

 private:
  struct State;
  std::shared_ptr<State> state_;
};

}  // namespace nexting::linux_remote
