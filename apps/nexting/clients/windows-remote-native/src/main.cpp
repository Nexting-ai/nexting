#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#pragma comment(lib, "ws2_32.lib")
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <future>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>
#include "libwebrtc.h"
#include "rtc_desktop_capturer.h"
#include "rtc_peerconnection.h"
#include "rtc_rtp_capabilities.h"
#include "rtc_video_frame.h"
#include "rtc_video_renderer.h"
#include "audio_buffer.hpp"
#include "terminal_protocol.hpp"

#include "virtual_mic_feeder.hpp"

namespace rtc = libwebrtc;
using Clock = std::chrono::steady_clock;

// Frames never leave this process. CRC includes visible I420 planes, not padding.
class FrameCounter final : public rtc::RTCVideoRenderer<rtc::scoped_refptr<rtc::RTCVideoFrame>> {
 public:
  bool computeCrc = false;
  std::atomic<uint64_t> frames{0};
  std::atomic<uint32_t> crc{0};
  std::atomic<int> width{0};
  std::atomic<int> height{0};
  explicit FrameCounter(bool enableCrc = false) : computeCrc(enableCrc) {}
  void OnFrame(rtc::scoped_refptr<rtc::RTCVideoFrame> frame) override {
    if (!frame || frame->width() <= 0 || frame->height() <= 0) return;
    width.store(frame->width());
    height.store(frame->height());
    if (computeCrc) {
      uint32_t value = 0xffffffffu;
      const auto plane = [&value](const uint8_t* data, int stride, int w, int h) {
        for (int y = 0; y < h; ++y) for (int x = 0; x < w; ++x) {
          value ^= data[y * stride + x];
          for (int bit = 0; bit < 8; ++bit) value = (value >> 1) ^ (0xedb88320u & (0u - (value & 1u)));
        }
      };
      plane(frame->DataY(), frame->StrideY(), frame->width(), frame->height());
      plane(frame->DataU(), frame->StrideU(), (frame->width() + 1) / 2, (frame->height() + 1) / 2);
      plane(frame->DataV(), frame->StrideV(), (frame->width() + 1) / 2, (frame->height() + 1) / 2);
      crc.store(~value);
    }
    ++frames;
  }
};

struct Channel final : rtc::RTCDataChannelObserver {
  rtc::scoped_refptr<rtc::RTCDataChannel> handle;
  std::atomic<bool> open{false};
  std::atomic<unsigned> received{0};
  std::string expected;
  bool sent = false;
  std::function<void(std::string_view, bool)> messageHandler;
  std::function<void(bool)> stateHandler;
  Channel(rtc::scoped_refptr<rtc::RTCDataChannel> channel, const char* payload,
          std::function<void(std::string_view, bool)> onMessage = {},
          std::function<void(bool)> onState = {})
      : handle(channel), expected(payload), messageHandler(std::move(onMessage)), stateHandler(std::move(onState)) {
    handle->RegisterObserver(this);
    // m144's state() reads an uninitialized member before the first callback.
    // Observe transitions/messages instead; never poll that wrapper field.
  }
  void OnStateChange(rtc::RTCDataChannelState state) override {
    const bool isOpen = state == rtc::RTCDataChannelOpen;
    open.store(isOpen);
    if (stateHandler) { try { stateHandler(isOpen); } catch (...) { } }
  }
  void OnMessage(const char* data, int size, bool binary) override {
    if (!binary && size == static_cast<int>(expected.size()) && std::memcmp(data, expected.data(), expected.size()) == 0) {
      open.store(true);
      ++received;
    }
    if (messageHandler && size >= 0) {
      try { messageHandler(std::string_view(data, static_cast<size_t>(size)), binary); } catch (...) { }
    }
  }
  void Send(const char* payload) {
    if (!sent && open.load()) {
      handle->Send(reinterpret_cast<const uint8_t*>(payload), static_cast<uint32_t>(std::strlen(payload)));
      sent = true;
    }
  }
  void Close() { handle->UnregisterObserver(); handle->Close(); }
  bool SendText(std::string_view payload, bool binary = false) {
    if (!open.load() || payload.size() > UINT32_MAX) return false;
    handle->Send(reinterpret_cast<const uint8_t*>(payload.data()), static_cast<uint32_t>(payload.size()), binary);
    return true;
  }
};

struct Candidate { std::string mid; int index; std::string sdp; };
class AudioCounter final : public rtc::AudioTrackSink {
 public:
  std::atomic<uint64_t> frames{0}, audibleFrames{0};
  std::atomic<bool> present{false};
  void OnData(const void* data, int bits, int rate, size_t channels, size_t count) override {
    if (!data || bits != 16 || rate < 8000 || rate > 192000 || channels == 0 || channels > 2 || count > 48000) return;
    const auto blocks = count / static_cast<size_t>(rate / 100);
    frames.fetch_add(blocks);
    if (nexting::audio::Audible(static_cast<const int16_t*>(data), count * channels)) audibleFrames.fetch_add(blocks);
  }
};
class RemoteMicTrackSink final : public rtc::AudioTrackSink {
public:
  std::atomic<nexting::virtual_mic::DriverFeeder *> feeder{nullptr};
  void OnData(const void *data, int bits, int rate, size_t channels,
              size_t count) override {
    if (!data || bits != 16 || rate < 8000 || rate > 192000 || channels == 0 ||
        channels > 2 || count > 48000)
      return;
    if (auto *target = feeder.load(std::memory_order_acquire)) {
      target->PushPcm(static_cast<const int16_t *>(data), count, rate,
                      channels);
    }
  }
};
class Peer final : public rtc::RTCPeerConnectionObserver {
 public:
  rtc::scoped_refptr<rtc::RTCPeerConnection> handle;
  FrameCounter& decoded;
  std::mutex mutex;
  std::vector<Candidate> candidates;
  std::atomic<unsigned> candidateCount{0};
  std::vector<std::unique_ptr<Channel>> channels;
  std::vector<rtc::scoped_refptr<rtc::RTCVideoTrack>> tracks;
  std::vector<rtc::scoped_refptr<rtc::RTCAudioTrack>> audioTracks;
  AudioCounter audio;
  RemoteMicTrackSink micSink;
  rtc::scoped_refptr<rtc::RTCAudioTrack> micTrack;
  std::string micTrackId;
  std::string micMid;
  std::function<void(std::string_view, std::string_view, bool)> dataHandler;
  std::function<void(std::string_view, bool)> channelHandler;
  std::function<void(rtc::RTCPeerConnectionState)> stateHandler;
  bool terminalOnly = false;
  bool fileOnly = false;
  bool micOnly = false;
  const char* expected;
  explicit Peer(FrameCounter& renderer, const char* incoming) : decoded(renderer), expected(incoming) {}
  void OnSignalingState(rtc::RTCSignalingState) override {}
  void OnPeerConnectionState(rtc::RTCPeerConnectionState state) override { if (stateHandler) { try { stateHandler(state); } catch (...) { } } }
  void OnIceGatheringState(rtc::RTCIceGatheringState) override {}
  void OnIceConnectionState(rtc::RTCIceConnectionState) override {}
  void OnAddStream(rtc::scoped_refptr<rtc::RTCMediaStream>) override {}
  void OnRemoveStream(rtc::scoped_refptr<rtc::RTCMediaStream>) override {}
  void OnRenegotiationNeeded() override {}
  void OnAddTrack(rtc::vector<rtc::scoped_refptr<rtc::RTCMediaStream>>, rtc::scoped_refptr<rtc::RTCRtpReceiver>) override {}
  void OnRemoveTrack(rtc::scoped_refptr<rtc::RTCRtpReceiver>) override {}
  void OnIceCandidate(rtc::scoped_refptr<rtc::RTCIceCandidate> candidate) override {
    ++candidateCount;
    std::lock_guard<std::mutex> lock(mutex);
    if (candidates.size() < 128) candidates.push_back({candidate->sdp_mid().std_string(), candidate->sdp_mline_index(), candidate->candidate().std_string()});
  }
  void OnDataChannel(rtc::scoped_refptr<rtc::RTCDataChannel> channel) override { AddChannel(channel); }
  void AddChannel(rtc::scoped_refptr<rtc::RTCDataChannel> channel) {
    if (!channel) throw std::runtime_error("data_channel_create");
    const auto label = channel->label().std_string();
    if (terminalOnly) {
      // In-band negotiation assigns SCTP stream IDs after the DTLS role is known.
      // The terminal protocol identifies each channel by its unique label.
      const bool terminalLabel = label == nexting::terminal::kControl || label == nexting::terminal::kOutput;
      bool duplicate = false;
      { std::lock_guard<std::mutex> lock(mutex); for (const auto& existing : channels) if (existing->handle->label().std_string() == label) duplicate = true; }
      if (!terminalLabel || duplicate) { channel->Close(); return; }
    }
    if (fileOnly) {
      bool duplicate = false;
      { std::lock_guard<std::mutex> lock(mutex); for (const auto& existing : channels) if (existing->handle->label().std_string() == label) duplicate = true; }
      if (duplicate || label != "file") { channel->Close(); return; }
    }
    if (micOnly) {
      bool duplicate = false;
      {
        std::lock_guard<std::mutex> lock(mutex);
        for (const auto &existing : channels)
          if (existing->handle->label().std_string() == label)
            duplicate = true;
      }
      if (duplicate || label != nexting::virtual_mic::kChannelLabel) {
        channel->Close();
        return;
      }
    }
    auto observer = std::make_unique<Channel>(channel, expected,
      [this, label](std::string_view data, bool binary) { if (dataHandler) dataHandler(label, data, binary); },
      [this, label](bool open) { if (channelHandler) channelHandler(label, open); });
    std::lock_guard<std::mutex> lock(mutex);
    channels.push_back(std::move(observer));
  }
  void SetDataHandler(std::function<void(std::string_view, std::string_view, bool)> handler) { dataHandler = std::move(handler); }
  void SetChannelHandler(std::function<void(std::string_view, bool)> handler) { channelHandler = std::move(handler); }
  void SetStateHandler(std::function<void(rtc::RTCPeerConnectionState)> handler) { stateHandler = std::move(handler); }
  bool SendChannel(std::string_view label, std::string_view payload, bool binary = false) {
    std::vector<Channel*> snapshot;
    { std::lock_guard<std::mutex> lock(mutex); for (auto& channel : channels) if (channel->handle->label().std_string() == label) snapshot.push_back(channel.get()); }
    bool sent = false;
    for (auto* channel : snapshot) sent = channel->SendText(payload, binary) || sent;
    return sent;
  }
  // Queued bytes on the first open channel with this label; nullopt when none is open.
  // The proxy call runs outside the observer lock, like SendChannel.
  std::optional<uint64_t> Buffered(std::string_view label) {
    Channel* open = nullptr;
    {
      std::lock_guard<std::mutex> lock(mutex);
      for (auto& channel : channels) {
        if (channel->open.load() && channel->handle->label().std_string() == label) { open = channel.get(); break; }
      }
    }
    if (!open) return std::nullopt;
    return open->handle->buffered_amount();
  }
  void OnTrack(rtc::scoped_refptr<rtc::RTCRtpTransceiver> transceiver) override {
    if (terminalOnly || fileOnly) return;
    if (transceiver->media_type() == rtc::RTCMediaType::AUDIO) {
      auto track = rtc::scoped_refptr<rtc::RTCAudioTrack>(static_cast<rtc::RTCAudioTrack*>(transceiver->receiver()->track().get()));
      if (!track)
        return;
      const std::string incomingId = track->id().std_string();
      const std::string incomingMid = transceiver->mid().std_string();
      bool isMicTrack = micOnly;
      if (!isMicTrack) {
        std::lock_guard<std::mutex> lock(mutex);
        isMicTrack = (!micMid.empty() && incomingMid == micMid) ||
                     (!micTrackId.empty() && incomingId == micTrackId);
      }
      if (isMicTrack) {
        std::lock_guard<std::mutex> lock(mutex);
        if (micTrack)
          micTrack->RemoveSink(&micSink);
        micTrack = track;
        micTrack->AddSink(&micSink);
        return;
      }
      track->AddSink(&audio);
      audio.present = true;
      std::lock_guard<std::mutex> lock(mutex);
      audioTracks.push_back(track);
      return;
    }
    if (micOnly || transceiver->media_type() != rtc::RTCMediaType::VIDEO)
      return;
    auto track = rtc::scoped_refptr<rtc::RTCVideoTrack>(static_cast<rtc::RTCVideoTrack*>(transceiver->receiver()->track().get()));
    track->AddRenderer(&decoded);
    std::lock_guard<std::mutex> lock(mutex);
    tracks.push_back(track);
  }
  void DeliverCandidates(Peer& target) {
    std::vector<Candidate> pending;
    { std::lock_guard<std::mutex> lock(mutex); pending.swap(candidates); }
    // Only candidates generated by these two in-process peers are ever consumed.
    for (const auto& candidate : pending) target.handle->AddCandidate(candidate.mid, candidate.index, candidate.sdp);
  }
  unsigned Received(const char* label) {
    std::lock_guard<std::mutex> lock(mutex);
    unsigned count = 0;
    for (const auto& channel : channels) if (channel->handle->label().std_string() == label) count += channel->received.load();
    return count;
  }
  void Send(const char* payload) {
    std::vector<Channel*> snapshot;
    { std::lock_guard<std::mutex> lock(mutex); for (auto& channel : channels) snapshot.push_back(channel.get()); }
    for (auto* channel : snapshot) channel->Send(payload);
  }
  void Close(rtc::scoped_refptr<rtc::RTCPeerConnectionFactory> factory) {
    if (!handle) return;
    // The pinned wrapper reads observer_ without its registration lock in ICE,
    // track and channel callbacks. Keep that pointer and this object live until
    // Close releases the native peer proxy and drains its signaling callbacks.
    handle->Close();
    handle->DeRegisterRTCPeerConnectionObserver();
    for (auto& track : tracks) track->RemoveRenderer(&decoded);
    tracks.clear();
    for (auto& track : audioTracks) track->RemoveSink(&audio);
    audioTracks.clear();
    if (micTrack) {
      micTrack->RemoveSink(&micSink);
      micTrack = nullptr;
    }
    micTrackId.clear();
    micMid.clear();
    for (auto& channel : channels) channel->Close();
    channels.clear();
    factory->Delete(handle);
    handle = nullptr;
  }
};

template <class T> T Await(std::future<T>& result, Clock::time_point deadline) {
  if (result.wait_until(deadline) != std::future_status::ready) throw std::runtime_error("operation_timeout");
  return result.get();
}
void SetDescription(Peer& peer, const std::string& sdp, const char* type, bool local, Clock::time_point deadline) {
  auto promise = std::make_shared<std::promise<bool>>();
  auto result = promise->get_future();
  const auto ok = [promise]() { promise->set_value(true); };
  const auto fail = [promise](const char*) { promise->set_value(false); };
  if (local) peer.handle->SetLocalDescription(sdp, type, ok, fail);
  else peer.handle->SetRemoteDescription(sdp, type, ok, fail);
  if (!Await(result, deadline)) throw std::runtime_error("set_description_failed");
}
std::string CreateDescription(Peer& peer, bool offer, rtc::scoped_refptr<rtc::RTCMediaConstraints> constraints, Clock::time_point deadline) {
  auto promise = std::make_shared<std::promise<std::string>>();
  auto result = promise->get_future();
  const auto ok = [promise](rtc::string sdp, rtc::string) { promise->set_value(sdp.std_string()); };
  const auto fail = [promise](const char*) { promise->set_exception(std::make_exception_ptr(std::runtime_error("create_description_failed"))); };
  if (offer) peer.handle->CreateOffer(ok, fail, constraints);
  else peer.handle->CreateAnswer(ok, fail, constraints);
  return Await(result, deadline);
}

struct Stats {
  uint64_t encoded = 0, audioPackets = 0, audioBytes = 0;
  std::string codec;
  std::optional<int> availableOutgoingBitrateBps;
  std::optional<double> lossFraction;
  std::string qualityLimitationReason;
  bool directPath = false;
  std::optional<bool> relayPath;
};
Stats ReadStats(Peer& peer, Clock::time_point deadline) {
  auto promise = std::make_shared<std::promise<Stats>>();
  auto result = promise->get_future();
  peer.handle->GetStats([promise](rtc::vector<rtc::scoped_refptr<rtc::MediaRTCStats>> reports) {
    Stats stats;
    std::map<std::string, std::string> codecs;
    std::string codecId;
    for (size_t i = 0; i < reports.size(); ++i) {
      const auto report = reports[i];
      const auto type = report->type().std_string();
      const auto members = report->Members();
      for (size_t j = 0; j < members.size(); ++j) {
        const auto member = members[j];
        if (!member->IsDefined()) continue;
        const auto name = member->GetName().std_string();
        if (type == "codec" && name == "mimeType") codecs[report->id().std_string()] = member->ValueString().std_string();
        if (type == "outbound-rtp" && name == "codecId") codecId = member->ValueString().std_string();
        if (type == "outbound-rtp" && name == "framesEncoded") stats.encoded = member->ValueUint32();
      }
    }
    stats.codec = codecs[codecId];
    promise->set_value(stats);
  }, [promise](const char*) { promise->set_exception(std::make_exception_ptr(std::runtime_error("stats_failed"))); });
  return Await(result, deadline);
}

int Loopback(int timeoutMs) {
  FrameCounter captured{false}, decoded{true};
  Peer host(decoded, "controller"), controller(decoded, "host");
  rtc::scoped_refptr<rtc::RTCPeerConnectionFactory> factory;
  rtc::scoped_refptr<rtc::RTCDesktopCapturer> capturer;
  rtc::scoped_refptr<rtc::RTCVideoSource> source;
  rtc::scoped_refptr<rtc::RTCVideoTrack> track;
  bool initialized = false, factoryInitialized = false, socketsInitialized = false, success = false;
  const char* failure = "none";
  Stats stats;
  const auto deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
  try {
    WSADATA sockets{};
    socketsInitialized = WSAStartup(MAKEWORD(2, 2), &sockets) == 0;
    if (!socketsInitialized) throw std::runtime_error("winsock_initialize");
    initialized = rtc::LibWebRTC::Initialize();
    if (!initialized) throw std::runtime_error("library_initialize");
    factory = rtc::LibWebRTC::CreateRTCPeerConnectionFactoryWithoutAudioDevices();
    if (!factory) throw std::runtime_error("factory_create");
    factoryInitialized = factory->Initialize();
    if (!factoryInitialized) throw std::runtime_error("factory_initialize");
    auto constraints = rtc::RTCMediaConstraints::Create();
    rtc::RTCConfiguration config;
    config.offer_to_receive_audio = false;
    config.screencast_min_bitrate = 300;
    config.tcp_candidate_policy = rtc::TcpCandidatePolicy::kTcpCandidatePolicyDisabled;
    host.handle = factory->Create(config, constraints);
    controller.handle = factory->Create(config, constraints);
    if (!host.handle || !controller.handle) throw std::runtime_error("peer_create");
    host.handle->RegisterRTCPeerConnectionObserver(&host);
    controller.handle->RegisterRTCPeerConnectionObserver(&controller);
    auto desktop = factory->GetDesktopDevice();
    auto screens = desktop->GetDesktopMediaList(rtc::kScreen);
    if (screens->UpdateSourceList(false, false) < 1) throw std::runtime_error("no_desktop");
    capturer = desktop->CreateDesktopCapturer(screens->GetSource(0), false);
    if (!capturer) throw std::runtime_error("capture_create");
    source = factory->CreateDesktopSource(capturer, "local-desktop", constraints);
    track = factory->CreateVideoTrack(source, "desktop-video");
    track->AddRenderer(&captured);
    auto transceiver = host.handle->AddTransceiver(track);
    auto capabilities = factory->GetRtpSenderCapabilities(rtc::RTCMediaType::VIDEO)->codecs();
    std::vector<rtc::scoped_refptr<rtc::RTCRtpCodecCapability>> h264;
    for (size_t i = 0; i < capabilities.size(); ++i) if (capabilities[i]->mime_type().std_string() == "video/H264") h264.push_back(capabilities[i]);
    if (h264.empty()) throw std::runtime_error("h264_unavailable");
    transceiver->SetCodecPreferences(rtc::vector<rtc::scoped_refptr<rtc::RTCRtpCodecCapability>>(h264));
    rtc::RTCDataChannelInit control;
    control.id = 0;
    host.AddChannel(host.handle->CreateDataChannel("control", &control));
    rtc::RTCDataChannelInit motion;
    motion.id = 1;
    motion.ordered = false;
    motion.reliable = false;
    motion.maxRetransmits = 0;
    host.AddChannel(host.handle->CreateDataChannel("motion", &motion));
    const auto offer = CreateDescription(host, true, constraints, deadline);
    SetDescription(host, offer, "offer", true, deadline);
    SetDescription(controller, offer, "offer", false, deadline);
    const auto answer = CreateDescription(controller, false, constraints, deadline);
    SetDescription(controller, answer, "answer", true, deadline);
    SetDescription(host, answer, "answer", false, deadline);
    if (capturer->Start(15) != rtc::RTCDesktopCapturer::CS_RUNNING) throw std::runtime_error("capture_start");
    while (Clock::now() < deadline) {
      host.DeliverCandidates(controller);
      controller.DeliverCandidates(host);
      host.Send("host"); controller.Send("controller");
      if (captured.frames >= 3 && decoded.frames >= 3 && host.Received("control") && controller.Received("control") && host.Received("motion") && controller.Received("motion")) {
        stats = ReadStats(host, deadline);
        if (stats.encoded >= 3 && stats.codec == "video/H264") { success = true; break; }
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    if (!success) {
      failure = "media_or_channel_timeout";
      std::fprintf(stderr, "hostCandidates=%u controllerCandidates=%u hostIce=%d controllerIce=%d hostPeer=%d controllerPeer=%d\n", host.candidateCount.load(), controller.candidateCount.load(), host.handle->ice_connection_state(), controller.handle->ice_connection_state(), host.handle->peer_connection_state(), controller.handle->peer_connection_state());
    }
  } catch (const std::exception&) { failure = "native_operation_failed"; }
  const unsigned controls = host.Received("control") + controller.Received("control");
  const unsigned motions = host.Received("motion") + controller.Received("motion");
  // Local stop precedes any eventual network/session notification.
  if (capturer) capturer->Stop();
  if (track) track->RemoveRenderer(&captured);
  host.Close(factory); controller.Close(factory);
  track = nullptr; source = nullptr; capturer = nullptr;
  if (factoryInitialized) factory->Terminate();
  factory = nullptr;
  if (initialized) rtc::LibWebRTC::Terminate();
  if (socketsInitialized) WSACleanup();
  std::printf("{\"version\":1,\"type\":\"loopbackResult\",\"success\":%s,\"transportReady\":false,\"capturedFrames\":%llu,\"encodedFrames\":%llu,\"decodedFrames\":%llu,\"decodedCrc32\":\"%08x\",\"codec\":\"%s\",\"controlReceived\":%u,\"motionReceived\":%u,\"cleanedUp\":true,\"error\":\"%s\"}\n",
      success ? "true" : "false", static_cast<unsigned long long>(captured.frames.load()), static_cast<unsigned long long>(stats.encoded), static_cast<unsigned long long>(decoded.frames.load()), decoded.crc.load(), stats.codec.c_str(), controls, motions, failure);
  return success ? 0 : 1;
}

#include "server.hpp"

int main(int argc, char** argv) {
  if (argc == 2 && std::strcmp(argv[1], "--wallpaper-version") == 0) {
    try {
      const auto source = nexting::wallpaper::CurrentSource();
      if (source.version.empty()) return 2;
      std::puts(source.version.c_str());
      return 0;
    } catch (...) { return 2; }
  }
  if (argc == 2 && std::strcmp(argv[1], "--wallpaper") == 0) {
    try {
      for (const auto& frame : nexting::wallpaper::ReadFrames("")) std::printf("%s\n", frame.c_str());
      return 0;
    } catch (...) { return 2; }
  }

  if (argc == 2 && std::strcmp(argv[1], "--terminal-observe") == 0) {
    try {
      if(GetFileType(GetStdHandle(STD_INPUT_HANDLE))!=FILE_TYPE_PIPE||GetFileType(GetStdHandle(STD_OUTPUT_HANDLE))!=FILE_TYPE_PIPE)return 2;
      nexting::terminal::OsMonitor monitor;native_worker::Output output;uint64_t lastEpoch=0;
      for(;;){DWORD count=0;if(!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE),nullptr,0,nullptr,&count,nullptr))break;if(count)break;
        LARGE_INTEGER counter{},frequency{};if(!QueryPerformanceCounter(&counter)||!QueryPerformanceFrequency(&frequency))break;const auto observedNs=static_cast<uint64_t>(static_cast<double>(counter.QuadPart)/(static_cast<double>(frequency.QuadPart)/1000000000.0));
        const auto value=monitor.refresh();const bool transition=lastEpoch!=value.epoch;lastEpoch=value.epoch;
        output.Send({{"type","osObservation"},{"osOwner",value.owner},{"osSession",value.session},{"available",value.available},{"lock",value.lock},{"transition",transition},{"revision",std::to_string(value.revision)},{"observedMonotonicNs",std::to_string(observedNs)}});
        if(output.failed||output.WriteStalled(1000))break;Sleep(250);
      }output.Stop();return 0;
    }catch(...){return 2;}
  }
  if (argc == 2 && std::strcmp(argv[1], "--virtual-mic-status") == 0) {
    try {
      std::puts(
          nexting::virtual_mic::BuildVirtualMicStatusJson().dump().c_str());
      return 0;
    } catch (...) {
      return 2;
    }
  }
  if (argc == 3 && std::strcmp(argv[1], "--virtual-mic-set-auto-switch") == 0) {
    const bool isTrue = std::strcmp(argv[2], "true") == 0;
    const bool isFalse = std::strcmp(argv[2], "false") == 0;
    if (!isTrue && !isFalse)
      return 2;
    try {
      if (!nexting::virtual_mic::WriteAutoSwitchConfig(isTrue))
        return 1;
      std::puts(
          nexting::virtual_mic::BuildVirtualMicStatusJson().dump().c_str());
      return 0;
    } catch (...) {
      return 2;
    }
  }
  if (argc == 2 &&
      std::strcmp(argv[1], "--virtual-mic-recover-default-input") == 0) {
    try {
      const bool recovered =
          nexting::virtual_mic::RecoverStaleDefaultInputBackup();
      std::printf("{\"version\":1,\"recovered\":%s}\n",
                  recovered ? "true" : "false");
      return 0;
    } catch (...) {
      return 2;
    }
  }

  if (argc == 2 && std::strcmp(argv[1], "--serve") == 0) return native_worker::Serve();
  if (argc == 2 && std::strcmp(argv[1], "--serve-warm") == 0) return native_worker::Serve(true);
  if (argc != 4 || std::strcmp(argv[1], "--loopback") || std::strcmp(argv[2], "--timeout-ms")) {
    std::fputs("Usage: nexting-remote-native --loopback --timeout-ms 1000..30000\n", stderr); return 2;
  }
  int timeout = 0;
  for (const char* c = argv[3]; *c; ++c) {
    if (*c < '0' || *c > '9' || timeout > 30000) return 2;
    timeout = timeout * 10 + (*c - '0');
  }
  if (timeout < 1000 || timeout > 30000) return 2;
  std::mutex mutex;
  std::condition_variable wake;
  bool finished = false;
  std::thread watchdog([&] {
    std::unique_lock<std::mutex> lock(mutex);
    if (!wake.wait_for(lock, std::chrono::milliseconds(timeout + 5000), [&] { return finished; })) {
      std::fputs("{\"version\":1,\"type\":\"loopbackResult\",\"success\":false,\"transportReady\":false,\"cleanedUp\":false,\"error\":\"hard_timeout\"}\n", stdout);
      std::fflush(stdout); std::_Exit(3);
    }
  });
  const int status = Loopback(timeout);
  { std::lock_guard<std::mutex> lock(mutex); finished = true; }
  wake.notify_one(); watchdog.join();
  return status;
}
