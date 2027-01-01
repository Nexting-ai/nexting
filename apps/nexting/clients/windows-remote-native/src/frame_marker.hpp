#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <optional>
#include <utility>
#include <vector>

// Pixel-carried display-switch marker (display.switch.marker.v2).
// Mirrors the Swift package (NextingRemoteWebRTC/WebRTCFrameSink.swift),
// RemoteFrameMarker.kt of the Android app and frame-marker.ts of the desktop app.
// Three spatial copies on the Y plane at (0,0), (w - 16*cell, 0), (0, h - 8*cell);
// 64 bits MSB-first (magic 0xD35A || token || CRC-16 CCITT), 8 bits per row,
// each bit encoded as two horizontally adjacent cell x cell luma blocks.
namespace nexting::frame_marker {

constexpr uint16_t kMagic = 0xD35Au;
constexpr int kBitCount = 64;
constexpr int kBitsPerRow = 8;
constexpr int kMinWidth = 128;
constexpr int kMinHeight = 64;
constexpr int kMaxWidth = 16384;
constexpr int kMaxHeight = 16384;
constexpr uint8_t kBrightLuma = 208u;
constexpr uint8_t kDarkLuma = 48u;
constexpr int kMinContrast = 48;

inline std::optional<int> CellSize(int width, int height) noexcept {
  if (width < kMinWidth || height < kMinHeight || width > kMaxWidth || height > kMaxHeight) {
    return std::nullopt;
  }
  return (width >= 256 && height >= 128) ? 8 : 4;
}

inline uint16_t Crc16(uint32_t token) noexcept {
  const std::array<uint8_t, 6> bytes = {
      static_cast<uint8_t>((kMagic >> 8) & 0xFFu),
      static_cast<uint8_t>(kMagic & 0xFFu),
      static_cast<uint8_t>((token >> 24) & 0xFFu),
      static_cast<uint8_t>((token >> 16) & 0xFFu),
      static_cast<uint8_t>((token >> 8) & 0xFFu),
      static_cast<uint8_t>(token & 0xFFu),
  };
  uint16_t crc = 0xFFFFu;
  for (const uint8_t byte : bytes) {
    crc ^= static_cast<uint16_t>(static_cast<uint16_t>(byte) << 8);
    for (int bit = 0; bit < 8; ++bit) {
      if ((crc & 0x8000u) != 0u) {
        crc = static_cast<uint16_t>((static_cast<unsigned>(crc) << 1) ^ 0x1021u);
      } else {
        crc = static_cast<uint16_t>(static_cast<unsigned>(crc) << 1);
      }
    }
  }
  return crc;
}

inline uint64_t Payload(uint32_t token) noexcept {
  return (static_cast<uint64_t>(kMagic) << 48) |
         (static_cast<uint64_t>(token) << 16) |
         static_cast<uint64_t>(Crc16(token));
}

inline std::array<std::pair<int, int>, 3> CopyOrigins(int width, int height, int cell) noexcept {
  const int copyWidth = 16 * cell;
  const int copyHeight = 8 * cell;
  return {{{0, 0}, {width - copyWidth, 0}, {0, height - copyHeight}}};
}

inline bool StampI420Y(uint8_t* dataY, int strideY, int width, int height, uint32_t token) noexcept {
  if (!dataY || token == 0u || strideY < width) return false;
  const auto cellOpt = CellSize(width, height);
  if (!cellOpt) return false;
  const int cell = *cellOpt;
  const uint64_t payload = Payload(token);
  const auto origins = CopyOrigins(width, height, cell);
  for (const auto& origin : origins) {
    const int ox = origin.first;
    const int oy = origin.second;
    for (int bit = 0; bit < kBitCount; ++bit) {
      const bool one = ((payload >> (63 - bit)) & 1ULL) != 0ULL;
      const uint8_t leftVal = one ? kBrightLuma : kDarkLuma;
      const uint8_t rightVal = one ? kDarkLuma : kBrightLuma;
      const int bx = ox + (bit % kBitsPerRow) * (cell * 2);
      const int by = oy + (bit / kBitsPerRow) * cell;
      for (int dy = 0; dy < cell; ++dy) {
        uint8_t* row = dataY + static_cast<size_t>(by + dy) * static_cast<size_t>(strideY);
        std::memset(row + bx, leftVal, static_cast<size_t>(cell));
        std::memset(row + bx + cell, rightVal, static_cast<size_t>(cell));
      }
    }
  }
  return true;
}

inline std::optional<uint32_t> DetectCopyI420Y(
    const uint8_t* dataY, int strideY, int ox, int oy, int cell) noexcept {
  const int sampleSide = cell - 2;
  if (!dataY || sampleSide <= 0) return std::nullopt;
  const int sampleCount = sampleSide * sampleSide;
  const int minDiff = kMinContrast * sampleCount;
  uint64_t value = 0;
  for (int bit = 0; bit < kBitCount; ++bit) {
    const int bx = ox + (bit % kBitsPerRow) * (cell * 2);
    const int by = oy + (bit / kBitsPerRow) * cell;
    int leftSum = 0;
    int rightSum = 0;
    for (int dy = 1; dy < cell - 1; ++dy) {
      const uint8_t* row = dataY + static_cast<size_t>(by + dy) * static_cast<size_t>(strideY);
      for (int dx = 1; dx < cell - 1; ++dx) {
        leftSum += static_cast<int>(row[bx + dx]);
        rightSum += static_cast<int>(row[bx + cell + dx]);
      }
    }
    const int diff = leftSum - rightSum;
    if (std::abs(diff) < minDiff) return std::nullopt;
    value = (value << 1) | (diff > 0 ? 1ULL : 0ULL);
  }
  if ((value >> 48) != kMagic) return std::nullopt;
  const uint32_t token = static_cast<uint32_t>((value >> 16) & 0xFFFFFFFFULL);
  const uint16_t crc = static_cast<uint16_t>(value & 0xFFFFULL);
  if (token == 0u || crc != Crc16(token)) return std::nullopt;
  return token;
}

inline std::optional<uint32_t> DetectI420Y(
    const uint8_t* dataY, int strideY, int width, int height) noexcept {
  if (!dataY || strideY < width) return std::nullopt;
  const auto cellOpt = CellSize(width, height);
  if (!cellOpt) return std::nullopt;
  const int cell = *cellOpt;
  const auto origins = CopyOrigins(width, height, cell);
  std::array<std::optional<uint32_t>, 3> decoded;
  for (size_t i = 0; i < origins.size(); ++i) {
    decoded[i] = DetectCopyI420Y(dataY, strideY, origins[i].first, origins[i].second, cell);
  }
  for (size_t i = 0; i < decoded.size(); ++i) {
    if (!decoded[i]) continue;
    int matches = 1;
    for (size_t j = i + 1; j < decoded.size(); ++j) {
      if (decoded[j] && *decoded[j] == *decoded[i]) ++matches;
    }
    if (matches >= 2) return *decoded[i];
  }
  return std::nullopt;
}

inline bool CopyAndStampYPlane(
    std::vector<uint8_t>& outY,
    const uint8_t* srcY,
    int srcStrideY,
    int width,
    int height,
    std::optional<uint32_t> token,
    bool* stampedOut = nullptr) {
  if (stampedOut) *stampedOut = false;
  if (!srcY || width <= 0 || height <= 0 || width > kMaxWidth || height > kMaxHeight || srcStrideY < width) {
    return false;
  }
  outY.resize(static_cast<size_t>(width) * static_cast<size_t>(height));
  for (int row = 0; row < height; ++row) {
    std::memcpy(
        outY.data() + static_cast<size_t>(row) * static_cast<size_t>(width),
        srcY + static_cast<size_t>(row) * static_cast<size_t>(srcStrideY),
        static_cast<size_t>(width));
  }
  if (token.has_value()) {
    const bool stamped = StampI420Y(outY.data(), width, width, height, *token);
    if (stampedOut) *stampedOut = stamped;
  }
  return true;
}

}  // namespace nexting::frame_marker
