#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

namespace nexting::file_channel {

inline constexpr const char* kLabel = "file";
// Matches wire.ts MAX_CONTROL_FRAME_BYTES (192 KiB, including the 1-byte type tag).
inline constexpr size_t kMaxFrameBytes = 192 * 1024;
// Base64 length for kMaxFrameBytes is 4 * ceil(196608 / 3) = 262144.
inline constexpr size_t kMaxBase64Bytes = ((kMaxFrameBytes + 2) / 3) * 4;
// SCTP buffered_amount high/low water marks so file bursts never starve control/motion.
inline constexpr uint64_t kSctpHighWaterBytes = 256 * 1024;
inline constexpr uint64_t kSctpLowWaterBytes = 128 * 1024;
inline constexpr uint64_t kControlPriorityLimitBytes = 256 * 1024;
// Bounded worker-side inbox/outbox budgets.
inline constexpr size_t kInboxMaxFrames = 512;
inline constexpr size_t kInboxMaxBytes = 16 * 1024 * 1024;
inline constexpr size_t kOutboxSoftBytes = 4 * 1024 * 1024;
inline constexpr size_t kOutboxHardBytes = 8 * 1024 * 1024;
inline constexpr size_t kOutboxHardFrames = 512;
inline constexpr size_t kStdoutMaxBytes = 32 * 1024 * 1024;
inline constexpr size_t kStdoutMaxFrames = 2048;

inline std::string Base64Encode(std::string_view input) {
  static constexpr char kAlphabet[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((input.size() + 2) / 3) * 4);
  size_t i = 0;
  while (i + 3 <= input.size()) {
    const uint32_t triple =
        (static_cast<uint32_t>(static_cast<unsigned char>(input[i])) << 16) |
        (static_cast<uint32_t>(static_cast<unsigned char>(input[i + 1])) << 8) |
        static_cast<uint32_t>(static_cast<unsigned char>(input[i + 2]));
    out.push_back(kAlphabet[(triple >> 18) & 0x3Fu]);
    out.push_back(kAlphabet[(triple >> 12) & 0x3Fu]);
    out.push_back(kAlphabet[(triple >> 6) & 0x3Fu]);
    out.push_back(kAlphabet[triple & 0x3Fu]);
    i += 3;
  }
  const size_t rem = input.size() - i;
  if (rem == 1) {
    const uint32_t triple =
        static_cast<uint32_t>(static_cast<unsigned char>(input[i])) << 16;
    out.push_back(kAlphabet[(triple >> 18) & 0x3Fu]);
    out.push_back(kAlphabet[(triple >> 12) & 0x3Fu]);
    out.push_back('=');
    out.push_back('=');
  } else if (rem == 2) {
    const uint32_t triple =
        (static_cast<uint32_t>(static_cast<unsigned char>(input[i])) << 16) |
        (static_cast<uint32_t>(static_cast<unsigned char>(input[i + 1])) << 8);
    out.push_back(kAlphabet[(triple >> 18) & 0x3Fu]);
    out.push_back(kAlphabet[(triple >> 12) & 0x3Fu]);
    out.push_back(kAlphabet[(triple >> 6) & 0x3Fu]);
    out.push_back('=');
  }
  return out;
}

inline bool Base64Decode(std::string_view input, std::string& out) {
  out.clear();
  if (input.empty() || (input.size() % 4) != 0 || input.size() > kMaxBase64Bytes) {
    return false;
  }
  static constexpr auto kTable = [] {
    std::array<int8_t, 256> table{};
    for (size_t i = 0; i < 256; ++i) table[i] = -1;
    for (int c = 'A'; c <= 'Z'; ++c) table[static_cast<size_t>(c)] = static_cast<int8_t>(c - 'A');
    for (int c = 'a'; c <= 'z'; ++c) table[static_cast<size_t>(c)] = static_cast<int8_t>(26 + c - 'a');
    for (int c = '0'; c <= '9'; ++c) table[static_cast<size_t>(c)] = static_cast<int8_t>(52 + c - '0');
    table[static_cast<size_t>('+')] = 62;
    table[static_cast<size_t>('/')] = 63;
    return table;
  }();

  size_t pad = 0;
  if (input[input.size() - 1] == '=') ++pad;
  if (input[input.size() - 2] == '=') ++pad;
  const size_t decodedSize = (input.size() / 4) * 3 - pad;
  if (decodedSize == 0 || decodedSize > kMaxFrameBytes) return false;
  out.reserve(decodedSize);

  for (size_t i = 0; i < input.size(); i += 4) {
    const bool last = (i + 4 == input.size());
    const unsigned char c0 = static_cast<unsigned char>(input[i]);
    const unsigned char c1 = static_cast<unsigned char>(input[i + 1]);
    const unsigned char c2 = static_cast<unsigned char>(input[i + 2]);
    const unsigned char c3 = static_cast<unsigned char>(input[i + 3]);
    const int8_t v0 = kTable[c0];
    const int8_t v1 = kTable[c1];
    if (v0 < 0 || v1 < 0) return false;
    if (c2 == '=') {
      if (!last || c3 != '=') return false;
      if ((v1 & 0x0F) != 0) return false;  // reject non-canonical trailing bits
      out.push_back(static_cast<char>((v0 << 2) | (v1 >> 4)));
      break;
    }
    const int8_t v2 = kTable[c2];
    if (v2 < 0) return false;
    if (c3 == '=') {
      if (!last) return false;
      if ((v2 & 0x03) != 0) return false;  // reject non-canonical trailing bits
      out.push_back(static_cast<char>((v0 << 2) | (v1 >> 4)));
      out.push_back(static_cast<char>(((v1 & 0x0F) << 4) | (v2 >> 2)));
      break;
    }
    const int8_t v3 = kTable[c3];
    if (v3 < 0) return false;
    out.push_back(static_cast<char>((v0 << 2) | (v1 >> 4)));
    out.push_back(static_cast<char>(((v1 & 0x0F) << 4) | (v2 >> 2)));
    out.push_back(static_cast<char>(((v2 & 0x03) << 6) | v3));
  }
  return out.size() == decodedSize;
}

inline bool IsValidFileFrame(std::string_view frame) {
  if (frame.empty() || frame.size() > kMaxFrameBytes) return false;
  const unsigned char tag = static_cast<unsigned char>(frame[0]);
  if (tag == 0x01) return frame.size() >= 2;
  if (tag == 0x02) return frame.size() > 25 && frame.size() <= 25 + 16384;
  return false;
}

inline bool ShouldPauseFileFlow(uint64_t sctpBuffered, size_t queuedBytes, bool currentlyPaused) {
  const uint64_t total = sctpBuffered + static_cast<uint64_t>(queuedBytes);
  if (currentlyPaused) {
    return total > kSctpLowWaterBytes && !(sctpBuffered <= kSctpLowWaterBytes && queuedBytes == 0);
  }
  return sctpBuffered > kSctpHighWaterBytes || queuedBytes >= kOutboxSoftBytes;
}

}  // namespace nexting::file_channel
