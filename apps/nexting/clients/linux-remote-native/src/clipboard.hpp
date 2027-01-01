#pragma once

#include <gio/gio.h>

#include <functional>
#include <memory>
#include <string>
#include <string_view>

#include "../../windows-remote-native/src/clipboard_protocol.hpp"

namespace nexting::linux_remote {

class ClipboardHost {
 public:
  using Changed = std::function<void()>;

  ClipboardHost(GDBusConnection* connection, std::string session, Changed changed);
  ~ClipboardHost();
  void receive(std::string_view frame);
  bool hasOutgoing() const;
  std::optional<std::string> nextFrame();
  void tick();
  const char* state() const;
  const nexting::clipboard::Counters& counters() const;

 private:
  struct State;
  std::shared_ptr<State> state_;
};

}  // namespace nexting::linux_remote
