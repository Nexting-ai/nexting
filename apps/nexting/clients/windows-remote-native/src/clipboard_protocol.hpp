#pragma once
// Portable clipboard-sync protocol (no Win32): codec, SHA-256, base64,
// reassembly, echo guard and a sans-IO host/controller session. Byte-compatible
// with the Swift package, NextingRemoteProtocol/RemoteClipboard.swift. Content is
// never logged; diagnostics carry counters, kinds, sizes and fixed reasons only.
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <deque>
#include <limits>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#include "json.hpp"

namespace nexting::clipboard {
using Json = nlohmann::json;
using Bytes = std::vector<uint8_t>;

constexpr const char* kChannelLabel = "clipboard";
constexpr const char* kTextType = "public.utf8-plain-text";
constexpr const char* kPngType = "public.png";
constexpr int64_t kProtocolVersion = 1;
constexpr size_t kMaxTextBytes = 1048576;
constexpr size_t kMaxImageBytes = 4194304;
constexpr size_t kChunkBytes = 16384;
constexpr size_t kMaxFrameBytes = 32768;
constexpr int64_t kResultTimeoutMs = 20000;
/// A transfer that cannot make progress (backpressured channel) fails after this.
constexpr int64_t kBackpressureTimeoutMs = 10000;

inline std::optional<size_t> Limit(std::string_view type) {
  if (type == kTextType) return kMaxTextBytes;
  if (type == kPngType) return kMaxImageBytes;
  return std::nullopt;
}
inline size_t ChunkCount(size_t byteCount) { return (byteCount + kChunkBytes - 1) / kChunkBytes; }

inline bool KnownReason(std::string_view reason) {
  static constexpr std::array<std::string_view, 9> known = {
    "too_large", "hash_mismatch", "unsupported_type", "disabled", "write_failed",
    "invalid", "superseded", "unavailable", "timeout"};
  for (const auto value : known) if (value == reason) return true;
  return false;
}

// ---- SHA-256 ----
class Sha256 {
  std::array<uint32_t, 8> h_{0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au, 0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u};
  std::array<uint8_t, 64> block_{};
  size_t blockSize_ = 0;
  uint64_t total_ = 0;
  static uint32_t Rotr(uint32_t value, int bits) { return (value >> bits) | (value << (32 - bits)); }
  void Compress(const uint8_t* p) {
    static constexpr std::array<uint32_t, 64> k = {
      0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
      0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
      0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
      0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
      0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
      0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
      0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
      0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u};
    std::array<uint32_t, 64> w{};
    for (size_t i = 0; i < 16; ++i) {
      w[i] = (static_cast<uint32_t>(p[i * 4]) << 24) | (static_cast<uint32_t>(p[i * 4 + 1]) << 16) |
             (static_cast<uint32_t>(p[i * 4 + 2]) << 8) | static_cast<uint32_t>(p[i * 4 + 3]);
    }
    for (size_t i = 16; i < 64; ++i) {
      const uint32_t s0 = Rotr(w[i - 15], 7) ^ Rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      const uint32_t s1 = Rotr(w[i - 2], 17) ^ Rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h_[0], b = h_[1], c = h_[2], d = h_[3], e = h_[4], f = h_[5], g = h_[6], hh = h_[7];
    for (size_t i = 0; i < 64; ++i) {
      const uint32_t t1 = hh + (Rotr(e, 6) ^ Rotr(e, 11) ^ Rotr(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
      const uint32_t t2 = (Rotr(a, 2) ^ Rotr(a, 13) ^ Rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      hh = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    h_[0] += a; h_[1] += b; h_[2] += c; h_[3] += d; h_[4] += e; h_[5] += f; h_[6] += g; h_[7] += hh;
  }
 public:
  void Update(const uint8_t* data, size_t size) {
    total_ += size;
    while (size > 0) {
      const size_t take = std::min(size, block_.size() - blockSize_);
      std::memcpy(block_.data() + blockSize_, data, take);
      blockSize_ += take; data += take; size -= take;
      if (blockSize_ == block_.size()) { Compress(block_.data()); blockSize_ = 0; }
    }
  }
  std::string HexDigest() {
    const uint64_t bits = total_ * 8;
    const uint8_t pad = 0x80;
    Update(&pad, 1);
    const uint8_t zero = 0;
    while (blockSize_ != 56) Update(&zero, 1);
    std::array<uint8_t, 8> length{};
    for (size_t i = 0; i < 8; ++i) length[i] = static_cast<uint8_t>(bits >> (56 - i * 8));
    Update(length.data(), length.size());
    static constexpr char hex[] = "0123456789abcdef";
    std::string out;
    out.reserve(64);
    for (const auto word : h_) for (int shift = 28; shift >= 0; shift -= 4) out.push_back(hex[(word >> shift) & 0xfu]);
    return out;
  }
};
inline std::string Sha256Hex(const uint8_t* data, size_t size) {
  Sha256 hash;
  hash.Update(data, size);
  return hash.HexDigest();
}
inline std::string Sha256Hex(const Bytes& data) { return Sha256Hex(data.data(), data.size()); }

// ---- base64 (standard alphabet, padded, strict like Foundation) ----
inline std::string Base64Encode(const uint8_t* data, size_t size) {
  static constexpr char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve((size + 2) / 3 * 4);
  for (size_t i = 0; i < size; i += 3) {
    const uint32_t a = data[i];
    const uint32_t b = i + 1 < size ? data[i + 1] : 0;
    const uint32_t c = i + 2 < size ? data[i + 2] : 0;
    const uint32_t triple = (a << 16) | (b << 8) | c;
    out.push_back(alphabet[(triple >> 18) & 63u]);
    out.push_back(alphabet[(triple >> 12) & 63u]);
    out.push_back(i + 1 < size ? alphabet[(triple >> 6) & 63u] : '=');
    out.push_back(i + 2 < size ? alphabet[triple & 63u] : '=');
  }
  return out;
}
inline std::optional<Bytes> Base64Decode(std::string_view text) {
  if (text.size() % 4 != 0) return std::nullopt;
  const auto value = [](char ch) -> int {
    if (ch >= 'A' && ch <= 'Z') return ch - 'A';
    if (ch >= 'a' && ch <= 'z') return ch - 'a' + 26;
    if (ch >= '0' && ch <= '9') return ch - '0' + 52;
    if (ch == '+') return 62;
    if (ch == '/') return 63;
    return -1;
  };
  size_t padding = 0;
  if (!text.empty() && text.back() == '=') padding = text.size() >= 2 && text[text.size() - 2] == '=' ? 2 : 1;
  Bytes out;
  out.reserve(text.size() / 4 * 3);
  for (size_t i = 0; i < text.size(); i += 4) {
    uint32_t triple = 0;
    const bool last = i + 4 == text.size();
    for (size_t j = 0; j < 4; ++j) {
      const char ch = text[i + j];
      int digit = 0;
      if (ch == '=') {
        if (!last || j < 4 - padding) return std::nullopt;
      } else {
        digit = value(ch);
        if (digit < 0) return std::nullopt;
      }
      triple = (triple << 6) | static_cast<uint32_t>(digit);
    }
    out.push_back(static_cast<uint8_t>(triple >> 16));
    if (!last || padding < 2) out.push_back(static_cast<uint8_t>(triple >> 8));
    if (!last || padding < 1) out.push_back(static_cast<uint8_t>(triple));
  }
  return out;
}

// ---- Content and frames ----
struct Content {
  std::string type;
  Bytes data;
  std::string sha256;
  static Content Make(std::string uniformType, Bytes bytes) {
    auto digest = Sha256Hex(bytes);
    return {std::move(uniformType), std::move(bytes), std::move(digest)};
  }
};

struct Hello {
  int64_t version = kProtocolVersion;
  bool enabled = true;
  int64_t maxTextBytes = static_cast<int64_t>(kMaxTextBytes);
  int64_t maxImageBytes = static_cast<int64_t>(kMaxImageBytes);
  bool Accepts(std::string_view type, size_t byteCount) const {
    if (type == kTextType) return static_cast<int64_t>(byteCount) <= maxTextBytes;
    if (type == kPngType) return static_cast<int64_t>(byteCount) <= maxImageBytes;
    return false;
  }
};

enum class FrameKind { Hello, Offer, Chunk, Result, Skipped };
struct Frame {
  FrameKind kind = FrameKind::Hello;
  Hello hello;
  std::string changeId, uniformType, sha256, reason;
  int64_t byteCount = 0, chunkCount = 0, index = 0;
  bool applied = false;
  Bytes data;
};

inline bool ValidChangeId(std::string_view value) {
  if (value.empty() || value.size() > 64) return false;
  for (const char ch : value) {
    const bool ok = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '-';
    if (!ok) return false;
  }
  return true;
}
inline bool ValidDigest(std::string_view value) {
  if (value.size() != 64) return false;
  for (const char ch : value) if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return false;
  return true;
}

/// Sorted keys (nlohmann objects are ordered maps) and `\/` like Foundation.
inline std::string Canonical(const Json& object) {
  const auto text = object.dump();
  std::string out;
  out.reserve(text.size() + 8);
  for (const char ch : text) {
    if (ch == '/') out.push_back('\\');
    out.push_back(ch);
  }
  return out;
}
struct FrameTooLarge : std::exception {};
inline std::string Checked(std::string text) {
  if (text.size() > kMaxFrameBytes) throw FrameTooLarge();
  return text;
}
inline std::string EncodeHello(const Hello& hello) {
  return Checked(Canonical({{"type", "clipboard.hello"}, {"v", hello.version}, {"enabled", hello.enabled},
    {"maxTextBytes", hello.maxTextBytes}, {"maxImageBytes", hello.maxImageBytes}}));
}
inline std::string EncodeOffer(const std::string& changeId, const Content& content) {
  return Checked(Canonical({{"type", "clipboard.offer"}, {"changeId", changeId}, {"uniformType", content.type},
    {"byteCount", content.data.size()}, {"sha256", content.sha256}, {"chunkCount", ChunkCount(content.data.size())}}));
}
inline std::string EncodeChunk(const std::string& changeId, size_t index, const uint8_t* data, size_t size) {
  return Checked(Canonical({{"type", "clipboard.chunk"}, {"changeId", changeId}, {"index", index},
    {"data", Base64Encode(data, size)}}));
}
inline std::string EncodeResult(const std::string& changeId, bool applied, std::string_view reason = {}) {
  Json object = {{"type", "clipboard.result"}, {"changeId", changeId}, {"status", applied ? "applied" : "rejected"}};
  if (!reason.empty()) object["reason"] = std::string(reason);
  return Checked(Canonical(object));
}
inline std::string EncodeSkipped(const std::string& type, size_t byteCount, std::string_view reason) {
  return Checked(Canonical({{"type", "clipboard.skipped"}, {"uniformType", type}, {"byteCount", byteCount},
    {"reason", std::string(reason)}}));
}

/// Accepts integers and integral doubles, never booleans (Foundation NSNumber rules).
inline bool ReadInt(const Json& object, const char* key, int64_t& out) {
  const auto it = object.find(key);
  if (it == object.end()) return false;
  if (it->is_number_unsigned()) {
    const auto value = it->get<uint64_t>();
    if (value > static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) return false;
    out = static_cast<int64_t>(value);
    return true;
  }
  if (it->is_number_integer()) { out = it->get<int64_t>(); return true; }
  if (it->is_number_float()) {
    const double value = it->get<double>();
    if (!std::isfinite(value) || std::floor(value) != value || std::fabs(value) > 9007199254740992.0) return false;
    out = static_cast<int64_t>(value);
    return true;
  }
  return false;
}
inline const std::string* ReadString(const Json& object, const char* key) {
  const auto it = object.find(key);
  if (it == object.end() || !it->is_string()) return nullptr;
  return it->get_ptr<const std::string*>();
}

/// Text or binary framing of one UTF-8 JSON object; nullopt for anything invalid.
inline std::optional<Frame> Decode(std::string_view raw) {
  if (raw.size() > kMaxFrameBytes) return std::nullopt;
  Json object;
  try { object = Json::parse(raw.begin(), raw.end()); } catch (...) { return std::nullopt; }
  if (!object.is_object()) return std::nullopt;
  const auto* type = ReadString(object, "type");
  if (!type) return std::nullopt;
  Frame frame;
  const auto changeId = [&]() {
    const auto* value = ReadString(object, "changeId");
    if (!value || !ValidChangeId(*value)) return false;
    frame.changeId = *value;
    return true;
  };
  if (*type == "clipboard.hello") {
    const auto enabled = object.find("enabled");
    if (enabled == object.end() || !enabled->is_boolean()) return std::nullopt;
    frame.kind = FrameKind::Hello;
    frame.hello.enabled = enabled->get<bool>();
    if (!ReadInt(object, "v", frame.hello.version) || !ReadInt(object, "maxTextBytes", frame.hello.maxTextBytes) ||
        !ReadInt(object, "maxImageBytes", frame.hello.maxImageBytes)) return std::nullopt;
    if (frame.hello.version < 1 || frame.hello.maxTextBytes < 0 || frame.hello.maxImageBytes < 0) return std::nullopt;
    return frame;
  }
  if (*type == "clipboard.offer") {
    frame.kind = FrameKind::Offer;
    const auto* uniformType = ReadString(object, "uniformType");
    const auto* sha = ReadString(object, "sha256");
    if (!changeId() || !ReadInt(object, "byteCount", frame.byteCount) || !ReadInt(object, "chunkCount", frame.chunkCount) ||
        !uniformType || !sha || !ValidDigest(*sha)) return std::nullopt;
    const auto limit = Limit(*uniformType);
    if (!limit || frame.byteCount < 1 || frame.byteCount > static_cast<int64_t>(*limit) ||
        frame.chunkCount != static_cast<int64_t>(ChunkCount(static_cast<size_t>(frame.byteCount)))) return std::nullopt;
    frame.uniformType = *uniformType;
    frame.sha256 = *sha;
    return frame;
  }
  if (*type == "clipboard.chunk") {
    frame.kind = FrameKind::Chunk;
    const auto* data = ReadString(object, "data");
    if (!changeId() || !ReadInt(object, "index", frame.index) || frame.index < 0 || !data) return std::nullopt;
    auto bytes = Base64Decode(*data);
    if (!bytes || bytes->empty() || bytes->size() > kChunkBytes) return std::nullopt;
    frame.data = std::move(*bytes);
    return frame;
  }
  if (*type == "clipboard.result") {
    frame.kind = FrameKind::Result;
    const auto* status = ReadString(object, "status");
    if (!changeId() || !status || (*status != "applied" && *status != "rejected")) return std::nullopt;
    frame.applied = *status == "applied";
    if (const auto* reason = ReadString(object, "reason")) frame.reason = KnownReason(*reason) ? *reason : "invalid";
    return frame;
  }
  if (*type == "clipboard.skipped") {
    frame.kind = FrameKind::Skipped;
    const auto* uniformType = ReadString(object, "uniformType");
    const auto* reason = ReadString(object, "reason");
    if (!ReadInt(object, "byteCount", frame.byteCount) || !uniformType || !Limit(*uniformType) || frame.byteCount < 0 || !reason) return std::nullopt;
    frame.uniformType = *uniformType;
    frame.reason = KnownReason(*reason) ? *reason : "invalid";
    return frame;
  }
  return std::nullopt;
}

// ---- Reassembly ----
struct AssemblerOutcome {
  enum class Kind { Pending, Complete, Rejected, Ignored } kind = Kind::Ignored;
  std::string changeId;
  std::string reason;
  Content content;
};
/// One transfer at a time over the ordered channel; a new offer supersedes an incomplete one.
class Assembler {
  std::optional<Frame> offer_;
  int64_t nextIndex_ = 0;
  Bytes buffer_;
  Hello limits_;
  void Reset() { offer_.reset(); nextIndex_ = 0; buffer_.clear(); buffer_.shrink_to_fit(); }
 public:
  explicit Assembler(Hello limits = {}) : limits_(limits) {}
  void UpdateLimits(Hello limits) { limits_ = limits; if (!limits.enabled) Reset(); }
  bool Receiving() const { return offer_.has_value(); }
  AssemblerOutcome Receive(const Frame& frame) {
    using Kind = AssemblerOutcome::Kind;
    if (frame.kind == FrameKind::Offer) {
      Reset();
      if (!limits_.enabled) return {Kind::Rejected, frame.changeId, "disabled", {}};
      if (!limits_.Accepts(frame.uniformType, static_cast<size_t>(frame.byteCount))) return {Kind::Rejected, frame.changeId, "too_large", {}};
      offer_ = frame;
      buffer_.reserve(static_cast<size_t>(frame.byteCount));
      return {Kind::Pending, {}, {}, {}};
    }
    if (frame.kind != FrameKind::Chunk || !offer_ || offer_->changeId != frame.changeId) return {Kind::Ignored, {}, {}, {}};
    if (frame.index != nextIndex_ || buffer_.size() + frame.data.size() > static_cast<size_t>(offer_->byteCount)) {
      Reset();
      return {Kind::Rejected, frame.changeId, "invalid", {}};
    }
    buffer_.insert(buffer_.end(), frame.data.begin(), frame.data.end());
    if (++nextIndex_ != offer_->chunkCount) return {Kind::Pending, {}, {}, {}};
    const auto offer = std::move(*offer_);
    auto data = std::move(buffer_);
    Reset();
    if (data.size() != static_cast<size_t>(offer.byteCount)) return {Kind::Rejected, frame.changeId, "invalid", {}};
    auto content = Content::Make(offer.uniformType, std::move(data));
    if (content.sha256 != offer.sha256) return {Kind::Rejected, frame.changeId, "hash_mismatch", {}};
    return {Kind::Complete, frame.changeId, {}, std::move(content)};
  }
};

// ---- Loop prevention ----
class EchoGuard {
 public:
  std::optional<std::string> synced, observed;
  explicit EchoGuard(std::optional<std::string> baseline = std::nullopt) : observed(std::move(baseline)) {}
  bool ShouldSendObserved(const std::string& digest) {
    const bool send = digest != observed && digest != synced;
    observed = digest;
    return send;
  }
  void NoteSynced(const std::string& digest) { synced = digest; observed = digest; }
};

struct Counters {
  uint64_t sent = 0, sentBytes = 0, received = 0, receivedBytes = 0, rejected = 0, skipped = 0, failed = 0;
  bool operator==(const Counters& other) const {
    return sent == other.sent && sentBytes == other.sentBytes && received == other.received &&
      receivedBytes == other.receivedBytes && rejected == other.rejected && skipped == other.skipped && failed == other.failed;
  }
  bool operator!=(const Counters& other) const { return !(*this == other); }
};

struct ApplyRequest { std::string changeId; Content content; };

/// Sans-IO session (port of RemoteClipboardSession.swift). The caller drains
/// `NextFrame` only while the channel is open and not backpressured, performs
/// local writes asynchronously and reports them through `ApplyFinished`.
class Session {
 public:
  enum class Role { Host, Controller };
  Session(Role role, bool localEnabled) : role_(role), localEnabled_(localEnabled), assembler_(LocalHello()) {}

  /// Host speaks first; the hello waits in the queue until the channel opens.
  void Start() { if (role_ == Role::Host && !closed_) control_.push_back(EncodeHello(LocalHello())); }
  void SetBaseline(std::optional<std::string> digest) { echo_ = EchoGuard(std::move(digest)); }
  bool Available() const { return localEnabled_ && peer_ && peer_->enabled && !closed_; }
  bool PeerAnnounced() const { return peer_.has_value(); }
  const Counters& counters() const { return counters_; }
  const char* State() const { return Available() ? "available" : !peer_ ? "waiting" : "unavailable"; }
  bool HasOutgoing() const { return !control_.empty() || active_.has_value(); }

  void SetLocalEnabled(bool enabled) {
    if (enabled == localEnabled_ || closed_) return;
    localEnabled_ = enabled;
    assembler_.UpdateLimits(LocalHello());
    if (!enabled) CancelActive();
    if (role_ == Role::Host || peer_) control_.push_back(EncodeHello(LocalHello()));
  }

  void Close() { closed_ = true; control_.clear(); active_.reset(); pending_.clear(); }

  /// Automatic watcher path: unchanged, echoed or unavailable content is never sent.
  void LocalChanged(Content content, int64_t nowMs) {
    if (!echo_.ShouldSendObserved(content.sha256) || !Available()) return;
    const auto limit = Limit(content.type);
    if (!limit || content.data.empty() || content.data.size() > *limit || !peer_->Accepts(content.type, content.data.size())) {
      ++counters_.skipped;
      return;
    }
    echo_.NoteSynced(content.sha256);
    // Supersede: an older automatic change no longer reports a result.
    CancelActive();
    pending_.clear();
    const auto changeId = NewChangeId();
    pending_[changeId] = nowMs + kResultTimeoutMs;
    active_ = Transfer{changeId, std::move(content), 0, false, nowMs};
  }

  /// Observed local change that will not be transferred (e.g. too large to read).
  void LocalSkipped(const std::string& type, size_t byteCount, const std::optional<std::string>& digest) {
    if (digest && !echo_.ShouldSendObserved(*digest)) return;
    if (!Available() || !Limit(type)) return;
    ++counters_.skipped;
    control_.push_back(EncodeSkipped(type, byteCount, "too_large"));
  }

  /// One inbound data-channel message. Returns content to write locally.
  std::optional<ApplyRequest> Receive(std::string_view raw) {
    if (closed_) return std::nullopt;
    const auto frame = Decode(raw);
    if (!frame) return std::nullopt;
    switch (frame->kind) {
      case FrameKind::Hello: {
        const bool first = !peer_;
        peer_ = frame->hello;
        if (role_ == Role::Controller && first) control_.push_back(EncodeHello(LocalHello()));
        if (!frame->hello.enabled) CancelActive();
        return std::nullopt;
      }
      case FrameKind::Offer:
      case FrameKind::Chunk: {
        auto outcome = assembler_.Receive(*frame);
        using Kind = AssemblerOutcome::Kind;
        if (outcome.kind == Kind::Pending || outcome.kind == Kind::Ignored) return std::nullopt;
        if (outcome.kind == Kind::Rejected) {
          ++counters_.rejected;
          control_.push_back(EncodeResult(outcome.changeId, false, outcome.reason));
          return std::nullopt;
        }
        // Record before writing: the local watcher may observe the write first.
        echo_.NoteSynced(outcome.content.sha256);
        return ApplyRequest{outcome.changeId, std::move(outcome.content)};
      }
      case FrameKind::Result: {
        const auto it = pending_.find(frame->changeId);
        if (it == pending_.end()) return std::nullopt;
        pending_.erase(it);
        if (!frame->applied) ++counters_.failed;
        return std::nullopt;
      }
      case FrameKind::Skipped:
      default:
        return std::nullopt;
    }
  }

  /// Completion of an ApplyRequest; reason is a fixed code when not applied.
  void ApplyFinished(const std::string& changeId, size_t byteCount, bool applied, std::string_view reason = "write_failed") {
    if (closed_) return;
    if (applied) { ++counters_.received; counters_.receivedBytes += byteCount; }
    else ++counters_.failed;
    control_.push_back(EncodeResult(changeId, applied, applied ? std::string_view() : reason));
  }

  /// Next frame for the wire: control frames first, then the active transfer.
  std::optional<std::string> NextFrame(int64_t nowMs) {
    if (closed_) return std::nullopt;
    if (!control_.empty()) {
      auto text = std::move(control_.front());
      control_.pop_front();
      return text;
    }
    if (!active_) return std::nullopt;
    auto& transfer = *active_;
    transfer.lastProgress = nowMs;
    if (!transfer.offerSent) {
      transfer.offerSent = true;
      return EncodeOffer(transfer.changeId, transfer.content);
    }
    const auto& data = transfer.content.data;
    const size_t start = transfer.nextChunk * kChunkBytes;
    const size_t size = std::min(kChunkBytes, data.size() - start);
    auto text = EncodeChunk(transfer.changeId, transfer.nextChunk, data.data() + start, size);
    if (++transfer.nextChunk == ChunkCount(data.size())) {
      ++counters_.sent;
      counters_.sentBytes += data.size();
      active_.reset();
    }
    return text;
  }

  /// Expires missing results and transfers stuck behind backpressure.
  void Tick(int64_t nowMs) {
    if (closed_) return;
    if (active_ && nowMs - active_->lastProgress > kBackpressureTimeoutMs) {
      pending_.erase(active_->changeId);
      active_.reset();
      ++counters_.failed;
    }
    for (auto it = pending_.begin(); it != pending_.end();) {
      if (nowMs >= it->second) { it = pending_.erase(it); ++counters_.failed; }
      else ++it;
    }
  }

 private:
  struct Transfer { std::string changeId; Content content; size_t nextChunk; bool offerSent; int64_t lastProgress; };
  Hello LocalHello() const { Hello hello; hello.enabled = localEnabled_; return hello; }
  void CancelActive() { if (active_) { pending_.erase(active_->changeId); active_.reset(); } }
  std::string NewChangeId() {
    // Unique per session; ids carry no content or identity.
    static constexpr char hex[] = "0123456789abcdef";
    std::string id = "w-";
    uint64_t value = ++sequence_ ^ (seed_ * 0x9e3779b97f4a7c15ull);
    for (int i = 0; i < 16; ++i) { id.push_back(hex[value & 0xfu]); value >>= 4; }
    return id + "-" + std::to_string(sequence_);
  }

  Role role_;
  bool localEnabled_;
  bool closed_ = false;
  std::optional<Hello> peer_;
  Assembler assembler_;
  EchoGuard echo_;
  std::deque<std::string> control_;
  std::optional<Transfer> active_;
  std::map<std::string, int64_t> pending_;
  Counters counters_;
  uint64_t sequence_ = 0;
  uint64_t seed_ = reinterpret_cast<uintptr_t>(this);
};
}  // namespace nexting::clipboard
