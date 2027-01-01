#pragma once
#include <cstddef>
namespace nexting::terminal {
// Complete legal snapshot (8MiB) plus delta (1MiB), framing and control reserve.
constexpr std::size_t kTerminalWireBytes = 18 * 1024 * 1024;
constexpr std::size_t kTerminalFrames = 2304;
constexpr std::size_t kTerminalInboxBytes = kTerminalWireBytes + 65536;
constexpr std::size_t kTerminalInboxFrames = kTerminalFrames + 128;
// Native stdout hex doubles wire bytes; reserve JSON envelopes and replies.
constexpr std::size_t kTerminalStdoutBytes = 40 * 1024 * 1024;
constexpr std::size_t kTerminalStdoutFrames = 2560;
constexpr bool QueueFits(std::size_t used, std::size_t count, std::size_t incoming,
                         std::size_t maxBytes, std::size_t maxFrames) {
  return count < maxFrames && used <= maxBytes && incoming <= maxBytes - used;
}
}
