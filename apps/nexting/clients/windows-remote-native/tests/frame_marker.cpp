#include "../src/frame_marker.hpp"
#include <cstdint>
#include <iostream>
#include <vector>

using namespace nexting::frame_marker;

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

void geometryAndCrc() {
  check(!CellSize(127, 64).has_value(), "width below 128 rejected");
  check(!CellSize(128, 63).has_value(), "height below 64 rejected");
  check(!CellSize(16385, 1080).has_value(), "width above 16384 rejected");
  check(CellSize(128, 64) == 4, "128x64 uses 4px cells");
  check(CellSize(200, 100) == 4, "200x100 uses 4px cells");
  check(CellSize(255, 128) == 4, "255x128 uses 4px cells");
  check(CellSize(256, 127) == 4, "256x127 uses 4px cells");
  check(CellSize(256, 128) == 8, "256x128 uses 8px cells");
  check(CellSize(1920, 1080) == 8, "1920x1080 uses 8px cells");

  const auto smallOrigins = CopyOrigins(200, 100, 4);
  check(smallOrigins[0].first == 0 && smallOrigins[0].second == 0 &&
            smallOrigins[1].first == 136 && smallOrigins[1].second == 0 &&
            smallOrigins[2].first == 0 && smallOrigins[2].second == 68,
        "200x100 origins match TS/Swift/Kotlin");

  const auto hdOrigins = CopyOrigins(1920, 1080, 8);
  check(hdOrigins[0].first == 0 && hdOrigins[0].second == 0 &&
            hdOrigins[1].first == 1792 && hdOrigins[1].second == 0 &&
            hdOrigins[2].first == 0 && hdOrigins[2].second == 1016,
        "1920x1080 origins match TS/Swift/Kotlin");

  // Cross-language CRC-16 CCITT check (init=0xFFFF, poly=0x1021, [0xD3,0x5A,token BE]).
  check(Crc16(0x9ABCDEF0u) == 0xCB45u, "CRC-16 vector 0x9ABCDEF0 matches Swift/TS/Kotlin");
  check(Crc16(42u) == 0xB2F0u, "CRC-16 vector 42 matches Swift/TS/Kotlin");
  check(Crc16(1u) == 0x27F9u, "CRC-16 vector 1 matches Swift/TS/Kotlin");
  check(Crc16(0x0000002Au) != Crc16(0x0000002Bu), "distinct tokens yield distinct CRCs");
}

void roundTripSizesAndStrides() {
  struct Case {
    int width;
    int height;
    int extraStride;
    uint32_t token;
  };
  const Case cases[] = {
      {1920, 1080, 0, 0x9ABCDEF0u},
      {1512, 982, 16, 0x51A2B3C4u},
      {320, 180, 8, 42u},
      {200, 100, 0, 7u},
      {129, 65, 17, 0xFFFFFFFFu},
      {128, 64, 0, 1u},
  };
  for (const auto& c : cases) {
    const int stride = c.width + c.extraStride;
    std::vector<uint8_t> y(static_cast<size_t>(stride) * static_cast<size_t>(c.height), 128u);
    check(StampI420Y(y.data(), stride, c.width, c.height, c.token), "stamp succeeds");
    check(DetectI420Y(y.data(), stride, c.width, c.height) == c.token, "detect round-trips");
  }

  std::vector<uint8_t> small(127u * 64u, 128u);
  check(!StampI420Y(small.data(), 127, 127, 64, 1u), "small frame stamp rejected");
  check(!DetectI420Y(small.data(), 127, 127, 64).has_value(), "small frame detect rejected");

  std::vector<uint8_t> hd(320u * 180u, 128u);
  check(!StampI420Y(hd.data(), 320, 320, 180, 0u), "zero token stamp rejected");
  check(!DetectI420Y(hd.data(), 320, 320, 180).has_value(), "flat frame yields no marker");
}

void votingAndQuantizationTolerance() {
  const int w = 320;
  const int h = 180;
  const uint32_t token = 0x12345678u;
  std::vector<uint8_t> y(static_cast<size_t>(w) * static_cast<size_t>(h), 100u);
  check(StampI420Y(y.data(), w, w, h, token), "stamp for voting test");

  // Quantization perturbation: compress 208->176 and 48->80 (contrast 96 >= 48).
  for (uint8_t& px : y) {
    if (px == kBrightLuma) px = 176u;
    else if (px == kDarkLuma) px = 80u;
  }
  check(DetectI420Y(y.data(), w, w, h) == token, "bounded quantization tolerated");

  // Corrupt copy 0 (top-left) -> copies 1 and 2 still provide quorum.
  for (int row = 0; row < 64; ++row) {
    for (int col = 0; col < 128; ++col) {
      y[static_cast<size_t>(row) * static_cast<size_t>(w) + static_cast<size_t>(col)] = 128u;
    }
  }
  check(DetectI420Y(y.data(), w, w, h) == token, "1 corrupted copy still achieves 2/3 quorum");

  // Also corrupt copy 1 (top-right) -> only 1 valid copy left, must fail.
  for (int row = 0; row < 64; ++row) {
    for (int col = w - 128; col < w; ++col) {
      y[static_cast<size_t>(row) * static_cast<size_t>(w) + static_cast<size_t>(col)] = 128u;
    }
  }
  check(!DetectI420Y(y.data(), w, w, h).has_value(), "2 corrupted copies rejected");

  // Contrast below threshold (140 vs 110 -> diff 30 < 48) must fail.
  std::vector<uint8_t> weak(static_cast<size_t>(w) * static_cast<size_t>(h), 125u);
  check(StampI420Y(weak.data(), w, w, h, token), "stamp weak contrast test");
  for (uint8_t& px : weak) {
    if (px == kBrightLuma) px = 140u;
    else if (px == kDarkLuma) px = 110u;
  }
  check(!DetectI420Y(weak.data(), w, w, h).has_value(), "sub-threshold contrast rejected");
}

void copyAndStampHelper() {
  const int w = 320;
  const int h = 180;
  const int srcStride = 352;
  std::vector<uint8_t> src(static_cast<size_t>(srcStride) * static_cast<size_t>(h), 0u);
  for (int row = 0; row < h; ++row) {
    for (int col = 0; col < w; ++col) {
      src[static_cast<size_t>(row) * static_cast<size_t>(srcStride) + static_cast<size_t>(col)] =
          static_cast<uint8_t>((row + col) & 0xFF);
    }
  }
  std::vector<uint8_t> out;
  bool stamped = false;
  check(CopyAndStampYPlane(out, src.data(), srcStride, w, h, 0xCAFEBABEu, &stamped),
        "CopyAndStampYPlane succeeds");
  check(stamped, "stamped flag set");
  check(out.size() == static_cast<size_t>(w) * static_cast<size_t>(h), "tight output size");
  check(DetectI420Y(out.data(), w, w, h) == 0xCAFEBABEu, "copied tight Y detects marker");
  // Interior pixel untouched by the 3 corner copies: (160, 90).
  check(out[static_cast<size_t>(90) * static_cast<size_t>(w) + 160u] == static_cast<uint8_t>((90 + 160) & 0xFF),
        "interior desktop pixels preserved");

  bool stampedNone = true;
  check(CopyAndStampYPlane(out, src.data(), srcStride, w, h, std::nullopt, &stampedNone),
        "CopyAndStampYPlane without token succeeds");
  check(!stampedNone && !DetectI420Y(out.data(), w, w, h).has_value(),
        "nullopt token leaves frame unmarked");
}
}  // namespace

int main() {
  geometryAndCrc();
  roundTripSizesAndStrides();
  votingAndQuantizationTolerance();
  copyAndStampHelper();
  std::cout << checks << " checks; " << failures << " failures\n";
  return failures ? 1 : 0;
}
