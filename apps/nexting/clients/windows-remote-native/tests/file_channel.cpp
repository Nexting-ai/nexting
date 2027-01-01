#include <cassert>
#include <cstdio>
#include <string>
#include <vector>
#include "../src/file_channel.hpp"

using namespace nexting::file_channel;

int main() {
  // Round-trip base64 across lengths 1..300 including binary 0x00..0xFF bytes.
  std::string pattern;
  pattern.reserve(256);
  for (int i = 0; i < 256; ++i) pattern.push_back(static_cast<char>(i));

  for (size_t len = 1; len <= 256; ++len) {
    const std::string_view slice(pattern.data(), len);
    const std::string encoded = Base64Encode(slice);
    assert(encoded.size() % 4 == 0);
    std::string decoded;
    assert(Base64Decode(encoded, decoded));
    assert(decoded == slice);
  }

  // Max-size control frame (192 KiB) encodes and decodes cleanly.
  {
    std::string maxControl(kMaxFrameBytes, 'a');
    maxControl[0] = 0x01;
    assert(IsValidFileFrame(maxControl));
    const std::string encoded = Base64Encode(maxControl);
    assert(encoded.size() == kMaxBase64Bytes);
    std::string decoded;
    assert(Base64Decode(encoded, decoded));
    assert(decoded == maxControl);
  }

  // Chunk frame (0x02 + 16B UUID + 8B offset + 1..16384B payload).
  {
    std::string minChunk(26, '\0');
    minChunk[0] = 0x02;
    assert(IsValidFileFrame(minChunk));
    std::string maxChunk(25 + 16384, '\x5a');
    maxChunk[0] = 0x02;
    assert(IsValidFileFrame(maxChunk));
    std::string emptyPayloadChunk(25, '\0');
    emptyPayloadChunk[0] = 0x02;
    assert(!IsValidFileFrame(emptyPayloadChunk));
    std::string oversizedChunk(25 + 16385, '\0');
    oversizedChunk[0] = 0x02;
    assert(!IsValidFileFrame(oversizedChunk));
  }

  // Reject malformed base64: empty, bad length, bad chars, bad padding, non-canonical bits, oversized.
  {
    std::string out;
    assert(!Base64Decode("", out));
    assert(!Base64Decode("abc", out));
    assert(!Base64Decode("ab!d", out));
    assert(!Base64Decode("=AAA", out));
    assert(!Base64Decode("AA=A", out));
    // Non-canonical trailing bits: 'A' (0) + 'B' (1, low 4 bits != 0) + "=="
    assert(!Base64Decode("AB==", out));
    // Non-canonical trailing bits: "AAB=" (v2 = 1, low 2 bits != 0)
    assert(!Base64Decode("AAB=", out));
    std::string tooBig(kMaxBase64Bytes + 4, 'A');
    assert(!Base64Decode(tooBig, out));
  }

  // Reject invalid frame tags and sizes.
  {
    assert(!IsValidFileFrame(""));
    assert(!IsValidFileFrame(std::string(1, '\x01')));
    assert(!IsValidFileFrame(std::string("\x03hello", 6)));
    std::string overMax(kMaxFrameBytes + 1, 'x');
    overMax[0] = 0x01;
    assert(!IsValidFileFrame(overMax));
  }

  // Flow control hysteresis.
  assert(!ShouldPauseFileFlow(0, 0, false));
  assert(!ShouldPauseFileFlow(kSctpHighWaterBytes, 0, false));
  assert(ShouldPauseFileFlow(kSctpHighWaterBytes + 1, 0, false));
  assert(ShouldPauseFileFlow(0, kOutboxSoftBytes, false));
  assert(ShouldPauseFileFlow(kSctpLowWaterBytes + 1, 0, true));
  assert(!ShouldPauseFileFlow(kSctpLowWaterBytes, 0, true));

  std::puts("file_channel_cpp_ok");
  return 0;
}
