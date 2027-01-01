// Portable tests for the clipboard protocol header (no Win32). Builds with MSVC
// (tests/clipboard.ps1) and with any C++17 compiler given the pinned json.hpp.
#include "../src/clipboard_protocol.hpp"
#include <iostream>
using namespace nexting::clipboard;
int failures = 0, checks = 0;
void check(bool ok, const char* name) { ++checks; if (!ok) { ++failures; std::cerr << "FAIL " << name << '\n'; } }
Bytes bytes(std::string_view text) { return Bytes(text.begin(), text.end()); }
Bytes pattern(size_t size) { Bytes out(size); for (size_t i = 0; i < size; ++i) out[i] = static_cast<uint8_t>((i * 131u + 7u) & 0xffu); return out; }
const std::string kHelloSha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

void Codec() {
  // Golden strings produced by Foundation JSONSerialization(.sortedKeys), as RemoteClipboardCodec.encode.
  check(EncodeHello({}) == R"({"enabled":true,"maxImageBytes":4194304,"maxTextBytes":1048576,"type":"clipboard.hello","v":1})", "hello golden");
  Hello off; off.enabled = false;
  check(EncodeHello(off) == R"({"enabled":false,"maxImageBytes":4194304,"maxTextBytes":1048576,"type":"clipboard.hello","v":1})", "disabled hello golden");
  const Bytes slashy{0xfb, 0xff, 0xfe, 0x3f};
  check(EncodeChunk("abc-1", 0, slashy.data(), slashy.size()) == R"({"changeId":"abc-1","data":"+\/\/+Pw==","index":0,"type":"clipboard.chunk"})", "chunk golden escapes slash");
  check(EncodeOffer("abc-1", Content::Make(kTextType, bytes("hello"))) ==
    R"({"byteCount":5,"changeId":"abc-1","chunkCount":1,"sha256":")" + kHelloSha + R"(","type":"clipboard.offer","uniformType":"public.utf8-plain-text"})", "offer golden");
  check(EncodeResult("abc-1", false, "hash_mismatch") == R"({"changeId":"abc-1","reason":"hash_mismatch","status":"rejected","type":"clipboard.result"})", "result golden");
  check(EncodeResult("abc-1", true) == R"({"changeId":"abc-1","status":"applied","type":"clipboard.result"})", "applied golden");
  check(EncodeSkipped(kPngType, 5000000, "too_large") == R"({"byteCount":5000000,"reason":"too_large","type":"clipboard.skipped","uniformType":"public.png"})", "skipped golden");

  const auto chunk = Decode(R"({"changeId":"abc-1","data":"+\/\/+Pw==","index":0,"type":"clipboard.chunk"})");
  check(chunk && chunk->kind == FrameKind::Chunk && chunk->data == slashy, "decodes escaped slash");
  const auto plain = Decode(R"({"type":"clipboard.chunk","changeId":"a","index":0.0,"data":"+//+Pw=="})");
  check(plain && plain->data == slashy && plain->index == 0, "decodes plain slash and integral double");
  const auto hello = Decode(R"({"type":"clipboard.hello","v":1,"enabled":false,"maxTextBytes":3,"maxImageBytes":4})");
  check(hello && !hello->hello.enabled && hello->hello.maxTextBytes == 3, "decodes hello");
  const auto reason = Decode(R"({"type":"clipboard.result","changeId":"a","status":"rejected","reason":"secret"})");
  check(reason && reason->reason == "invalid", "unknown reason maps to invalid");
  const char* invalid[] = {
    R"({"type":"clipboard.hello","v":true,"enabled":true,"maxTextBytes":1,"maxImageBytes":1})",
    R"({"type":"clipboard.hello","v":0,"enabled":true,"maxTextBytes":1,"maxImageBytes":1})",
    R"({"type":"clipboard.offer","changeId":"a_b","uniformType":"public.utf8-plain-text","byteCount":5,"sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824","chunkCount":1})",
    R"({"type":"clipboard.offer","changeId":"a","uniformType":"public.utf8-plain-text","byteCount":5,"sha256":"2CF24DBA5FB0A30E26E83B2AC5B9E29E1B161E5C1FA7425E73043362938B9824","chunkCount":1})",
    R"({"type":"clipboard.offer","changeId":"a","uniformType":"public.utf8-plain-text","byteCount":5,"sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824","chunkCount":2})",
    R"({"type":"clipboard.offer","changeId":"a","uniformType":"public.tiff","byteCount":5,"sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824","chunkCount":1})",
    R"({"type":"clipboard.offer","changeId":"a","uniformType":"public.utf8-plain-text","byteCount":1048577,"sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824","chunkCount":65})",
    R"({"type":"clipboard.chunk","changeId":"a","index":0,"data":""})",
    R"({"type":"clipboard.chunk","changeId":"a","index":0,"data":"aGVsbG8"})",
    R"({"type":"clipboard.chunk","changeId":"a","index":-1,"data":"aGVsbG8="})",
    R"({"type":"clipboard.result","changeId":"a","status":"ok"})",
    R"({"type":"clipboard.other"})", "[1]", "not json",
  };
  for (const char* text : invalid) check(!Decode(text), text);
  check(!Decode(std::string(kMaxFrameBytes + 1, ' ')), "oversized frame rejected");

  // SHA-256 / base64 known vectors.
  check(Sha256Hex(bytes("")) == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "sha256 empty");
  check(Sha256Hex(bytes("hello")) == kHelloSha, "sha256 hello");
  check(Sha256Hex(bytes("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")) == "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1", "sha256 two blocks");
  check(Sha256Hex(Bytes(1000000, 'a')) == "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0", "sha256 million a");
  check(Base64Encode(slashy.data(), slashy.size()) == "+//+Pw==", "base64 encode");
  for (size_t size : {0u, 1u, 2u, 3u, 4u, 16384u}) {
    const auto data = pattern(size);
    const auto decoded = Base64Decode(Base64Encode(data.data(), data.size()));
    check(decoded && *decoded == data, "base64 round trip");
  }
  check(!Base64Decode("aGVsbG8"), "base64 needs padding");
  check(!Base64Decode("aG=sbG8="), "base64 rejects inner padding");
  check(!Base64Decode("aGVs bG8="), "base64 rejects whitespace");
}

std::vector<std::string> Frames(Session& session, int64_t now = 0) {
  std::vector<std::string> out;
  while (auto frame = session.NextFrame(now)) out.push_back(std::move(*frame));
  return out;
}

void AssemblerTests() {
  const auto content = Content::Make(kPngType, pattern(kChunkBytes + 10));
  Session sender(Session::Role::Host, true);
  sender.Start();
  (void)sender.Receive(EncodeHello({}));
  sender.LocalChanged(content, 0);
  auto frames = Frames(sender);
  check(frames.size() == 4, "hello + offer + 2 chunks");
  for (const auto& frame : frames) check(frame.size() <= kMaxFrameBytes, "frame under 32 KiB");
  Assembler assembler;
  AssemblerOutcome last;
  for (size_t i = 1; i < frames.size(); ++i) last = assembler.Receive(*Decode(frames[i]));
  check(last.kind == AssemblerOutcome::Kind::Complete && last.content.data == content.data, "reassembles verified content");

  auto offer = *Decode(frames[1]);
  offer.sha256 = std::string(64, '0');
  Assembler mismatch;
  (void)mismatch.Receive(offer); (void)mismatch.Receive(*Decode(frames[2]));
  check(mismatch.Receive(*Decode(frames[3])).reason == "hash_mismatch", "hash mismatch rejected");

  Assembler order;
  (void)order.Receive(*Decode(frames[1]));
  const auto skipped = order.Receive(*Decode(frames[3]));
  check(skipped.kind == AssemblerOutcome::Kind::Rejected && skipped.reason == "invalid", "out of order rejected");
  check(order.Receive(*Decode(frames[2])).kind == AssemblerOutcome::Kind::Ignored, "stray chunk ignored");

  Assembler supersede;
  (void)supersede.Receive(*Decode(frames[1])); (void)supersede.Receive(*Decode(frames[2]));
  Session other(Session::Role::Host, true);
  (void)other.Receive(EncodeHello({}));
  other.LocalChanged(Content::Make(kTextType, bytes("hi")), 0);
  const auto next = Frames(other);
  (void)supersede.Receive(*Decode(next[0]));
  check(supersede.Receive(*Decode(next[1])).kind == AssemblerOutcome::Kind::Complete, "new offer supersedes");
  check(supersede.Receive(*Decode(frames[3])).kind == AssemblerOutcome::Kind::Ignored, "old chunk ignored after supersede");

  Hello small; small.maxImageBytes = 10;
  check(Assembler(small).Receive(*Decode(frames[1])).reason == "too_large", "own limit enforced");
  Hello disabled; disabled.enabled = false;
  check(Assembler(disabled).Receive(*Decode(frames[1])).reason == "disabled", "disabled rejects");
}

void EchoTests() {
  EchoGuard guard(std::string("base"));
  check(!guard.ShouldSendObserved("base"), "baseline not sent");
  check(guard.ShouldSendObserved("a"), "new change sent");
  check(!guard.ShouldSendObserved("a"), "unchanged not resent");
  guard.NoteSynced("remote");
  check(!guard.ShouldSendObserved("remote"), "synced not echoed");
  check(guard.ShouldSendObserved("a"), "different content sent");
  check(!guard.ShouldSendObserved("remote"), "snapshot/restore not echoed");
}

void SessionTests() {
  Session host(Session::Role::Host, true), controller(Session::Role::Controller, true);
  check(Frames(controller).empty(), "controller never speaks first");
  host.SetBaseline(Sha256Hex(bytes("old")));
  host.Start();
  check(!host.Available() && std::string(host.State()) == "waiting", "host waits for peer hello");
  const auto pump = [&](int64_t now) {
    for (int round = 0; round < 8; ++round) {
      for (auto& text : Frames(host, now)) if (auto apply = controller.Receive(text)) controller.ApplyFinished(apply->changeId, apply->content.data.size(), true);
      for (auto& text : Frames(controller, now)) if (auto apply = host.Receive(text)) host.ApplyFinished(apply->changeId, apply->content.data.size(), apply->content.type == kTextType, "unsupported_type");
    }
  };
  pump(0);
  check(host.Available() && controller.Available(), "both available after hello exchange");
  host.LocalChanged(Content::Make(kTextType, bytes("old")), 0);
  check(!host.HasOutgoing(), "baseline content never pushed on connect");
  host.LocalChanged(Content::Make(kTextType, bytes("computer")), 0);
  pump(0);
  check(host.counters().sent == 1 && controller.counters().received == 1, "host to controller delivered");
  controller.LocalChanged(Content::Make(kTextType, bytes("computer")), 0);
  check(!controller.HasOutgoing(), "applied content not echoed back");
  controller.LocalChanged(Content::Make(kTextType, bytes("phone")), 0);
  pump(0);
  check(host.counters().received == 1 && host.counters().receivedBytes == 5, "controller to host applied");
  host.LocalChanged(Content::Make(kTextType, bytes("phone")), 0);
  check(!host.HasOutgoing(), "host write observed by listener not echoed");
  controller.LocalChanged(Content::Make(kPngType, pattern(100)), 0);
  pump(0);
  check(controller.counters().failed == 1 && host.counters().failed == 1, "unsupported write reported back as failure");

  // Supersede: a newer local change replaces an unfinished one.
  host.LocalChanged(Content::Make(kPngType, pattern(kChunkBytes * 3)), 0);
  (void)host.NextFrame(0); (void)host.NextFrame(0);
  host.LocalChanged(Content::Make(kTextType, bytes("latest")), 0);
  const auto superseding = Frames(host);
  check(superseding.size() == 2 && Decode(superseding[0])->uniformType == kTextType, "latest clipboard wins");

  // Missing result and backpressure fail visibly via counters.
  const auto failedBefore = host.counters().failed;
  host.Tick(kResultTimeoutMs + 1);
  check(host.counters().failed == failedBefore + 1, "missing result times out");
  host.LocalChanged(Content::Make(kTextType, bytes("stuck")), 100000);
  host.Tick(100000 + kBackpressureTimeoutMs + 1);
  check(host.counters().failed == failedBefore + 2 && !host.HasOutgoing(), "backpressure timeout drops transfer");

  // Toggle: controller re-announces; peer disabled cancels sends.
  controller.SetLocalEnabled(false);
  const auto toggled = Frames(controller);
  check(toggled.size() == 1 && !Decode(toggled[0])->hello.enabled, "controller re-announces disabled");
  for (const auto& text : toggled) (void)host.Receive(text);
  check(!host.Available() && std::string(host.State()) == "unavailable", "peer disabled makes host unavailable");
  host.LocalChanged(Content::Make(kTextType, bytes("blocked")), 0);
  check(!host.HasOutgoing(), "nothing sent while disabled");
  Session rejectedController(Session::Role::Controller, false);
  (void)rejectedController.Receive(EncodeHello({}));
  Frames(rejectedController);
  Session sender(Session::Role::Host, true);
  (void)sender.Receive(EncodeHello({}));
  sender.LocalChanged(Content::Make(kTextType, bytes("x")), 0);
  for (const auto& text : Frames(sender)) (void)rejectedController.Receive(text);
  const auto reply = Frames(rejectedController);
  check(reply.size() == 1 && Decode(reply[0])->reason == "disabled", "disabled receiver answers with a result");

  Session skipper(Session::Role::Host, true);
  (void)skipper.Receive(EncodeHello({}));
  skipper.LocalSkipped(kPngType, 9000000, std::string("digest"));
  const auto skippedFrames = Frames(skipper);
  check(skippedFrames.size() == 1 && Decode(skippedFrames[0])->kind == FrameKind::Skipped, "oversize change announced as skipped");
  skipper.Close();
  skipper.LocalChanged(Content::Make(kTextType, bytes("closed")), 0);
  check(!skipper.HasOutgoing(), "closed session sends nothing");
}

int main() {
  Codec();
  AssemblerTests();
  EchoTests();
  SessionTests();
  std::cout << checks << " checks; " << failures << " failures\n";
  return failures ? 1 : 0;
}
