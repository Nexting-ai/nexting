#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#pragma comment(lib, "ws2_32.lib")

#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <future>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "../src/virtual_mic_protocol.hpp"
#include "json.hpp"
#include "libwebrtc.h"
#include "rtc_logging.h"
#include "rtc_peerconnection.h"

namespace rtc = libwebrtc;
using Clock = std::chrono::steady_clock;

// Phase 4.0 Verification Prerequisite:
// Proves on the production no-audio-devices libwebrtc.dll
// (CreateRTCPeerConnectionFactoryWithoutAudioDevices) that a Host peer holding:
//   1. a `sendonly` system-audio transceiver (`screen`),
//   2. a `recvonly` remote-mic transceiver (`remote-mic`), AND
//   3. an in-band (`negotiated = false`) `remote-mic` DataChannel
// cleanly decodes inbound 48 kHz Opus 440 Hz PCM frames via
// AudioTrackSink::OnData with zero OS audio devices opened and zero
// libwebrtc.dll rebuild required!

namespace {

constexpr double kPi = 3.14159265358979323846;

class UplinkAudioSink final : public rtc::AudioTrackSink {
public:
  std::atomic<uint64_t> callbacks{0};
  std::atomic<uint64_t> frames{0};
  std::atomic<uint64_t> audibleCallbacks{0};
  std::atomic<uint64_t> zeroCrossings{0};
  std::mutex statsMutex;
  double sumSq = 0.0;
  double prevSample = 0.0;
  bool hasPrev = false;

  void OnData(const void *data, int bits, int rate, size_t channels,
              size_t count) override {
    if (!data || bits != 16 || rate != 48000 || channels == 0 || channels > 2 ||
        count == 0)
      return;
    const auto *pcm = static_cast<const int16_t *>(data);
    double localSumSq = 0.0;
    uint64_t localCrossings = 0;
    bool audible = false;
    {
      std::lock_guard<std::mutex> lock(statsMutex);
      for (size_t i = 0; i < count; ++i) {
        const double s = static_cast<double>(pcm[i * channels]) / 32768.0;
        if (std::fabs(s) > 0.02)
          audible = true;
        localSumSq += s * s;
        if (hasPrev && ((prevSample <= 0.0 && s > 0.0) ||
                        (prevSample >= 0.0 && s < 0.0))) {
          ++localCrossings;
        }
        prevSample = s;
        hasPrev = true;
      }
      sumSq += localSumSq;
    }
    zeroCrossings.fetch_add(localCrossings);
    frames.fetch_add(count);
    callbacks.fetch_add(1);
    if (audible)
      audibleCallbacks.fetch_add(1);
  }
};

struct DataChannelObserver final : public rtc::RTCDataChannelObserver {
  rtc::scoped_refptr<rtc::RTCDataChannel> handle;
  std::atomic<bool> open{false};
  std::atomic<unsigned> validFrames{0};

  explicit DataChannelObserver(rtc::scoped_refptr<rtc::RTCDataChannel> dc)
      : handle(dc) {
    handle->RegisterObserver(this);
  }
  void OnStateChange(rtc::RTCDataChannelState state) override {
    open.store(state == rtc::RTCDataChannelOpen);
  }
  void OnMessage(const char *data, int size, bool binary) override {
    if (!binary || !data || size <= 0)
      return;
    const auto decoded = nexting::virtual_mic::DecodeFrame(
        std::string_view(data, static_cast<size_t>(size)));
    if (decoded.has_value() &&
        decoded->kind != nexting::virtual_mic::DecodedMessage::Kind::Ignored) {
      validFrames.fetch_add(1);
    }
  }
  bool SendBinary(const std::string &bytes) {
    if (!open.load())
      return false;
    handle->Send(reinterpret_cast<const uint8_t *>(bytes.data()),
                 static_cast<uint32_t>(bytes.size()), true);
    return true;
  }
  void Close() {
    handle->UnregisterObserver();
    handle->Close();
  }
};

struct Candidate {
  std::string mid;
  int index;
  std::string sdp;
};

class Peer final : public rtc::RTCPeerConnectionObserver {
public:
  rtc::scoped_refptr<rtc::RTCPeerConnection> handle;
  UplinkAudioSink audioSink;
  std::atomic<bool> connected{false};
  std::mutex mutex;
  std::vector<Candidate> candidates;
  std::vector<rtc::scoped_refptr<rtc::RTCAudioTrack>> audioTracks;
  std::unique_ptr<DataChannelObserver> micDc;

  void OnSignalingState(rtc::RTCSignalingState) override {}
  void OnPeerConnectionState(rtc::RTCPeerConnectionState state) override {
    connected.store(state == rtc::RTCPeerConnectionStateConnected);
  }
  void OnIceGatheringState(rtc::RTCIceGatheringState) override {}
  void OnIceConnectionState(rtc::RTCIceConnectionState) override {}
  void OnAddStream(rtc::scoped_refptr<rtc::RTCMediaStream>) override {}
  void OnRemoveStream(rtc::scoped_refptr<rtc::RTCMediaStream>) override {}
  void OnRenegotiationNeeded() override {}
  void OnAddTrack(rtc::vector<rtc::scoped_refptr<rtc::RTCMediaStream>>,
                  rtc::scoped_refptr<rtc::RTCRtpReceiver>) override {}
  void OnRemoveTrack(rtc::scoped_refptr<rtc::RTCRtpReceiver>) override {}
  void
  OnIceCandidate(rtc::scoped_refptr<rtc::RTCIceCandidate> candidate) override {
    std::lock_guard<std::mutex> lock(mutex);
    if (candidates.size() < 128) {
      candidates.push_back({candidate->sdp_mid().std_string(),
                            candidate->sdp_mline_index(),
                            candidate->candidate().std_string()});
    }
  }
  void OnDataChannel(rtc::scoped_refptr<rtc::RTCDataChannel> channel) override {
    if (!channel ||
        channel->label().std_string() != nexting::virtual_mic::kChannelLabel)
      return;
    std::lock_guard<std::mutex> lock(mutex);
    micDc = std::make_unique<DataChannelObserver>(channel);
  }
  void
  OnTrack(rtc::scoped_refptr<rtc::RTCRtpTransceiver> transceiver) override {
    if (transceiver->media_type() != rtc::RTCMediaType::AUDIO)
      return;
    auto track = rtc::scoped_refptr<rtc::RTCAudioTrack>(
        static_cast<rtc::RTCAudioTrack *>(
            transceiver->receiver()->track().get()));
    track->AddSink(&audioSink);
    std::lock_guard<std::mutex> lock(mutex);
    audioTracks.push_back(track);
  }
  void DeliverCandidates(Peer &target) {
    std::vector<Candidate> pending;
    {
      std::lock_guard<std::mutex> lock(mutex);
      pending.swap(candidates);
    }
    for (const auto &c : pending) {
      target.handle->AddCandidate(c.mid, c.index, c.sdp);
    }
  }
  void Close(rtc::scoped_refptr<rtc::RTCPeerConnectionFactory> factory) {
    if (!handle)
      return;
    handle->Close();
    handle->DeRegisterRTCPeerConnectionObserver();
    for (auto &track : audioTracks)
      track->RemoveSink(&audioSink);
    audioTracks.clear();
    if (micDc) {
      micDc->Close();
      micDc.reset();
    }
    factory->Delete(handle);
    handle = nullptr;
  }
};

template <class T> T Await(std::future<T> &future, Clock::time_point deadline) {
  if (future.wait_until(deadline) != std::future_status::ready)
    throw std::runtime_error("operation_timeout");
  return future.get();
}

std::string
CreateDescription(Peer &peer, bool offer,
                  rtc::scoped_refptr<rtc::RTCMediaConstraints> constraints,
                  Clock::time_point deadline) {
  auto promise = std::make_shared<std::promise<std::string>>();
  auto future = promise->get_future();
  const auto ok = [promise](rtc::string sdp, rtc::string) {
    promise->set_value(sdp.std_string());
  };
  const auto fail = [promise](const char *) {
    promise->set_exception(std::make_exception_ptr(
        std::runtime_error("create_description_failed")));
  };
  if (offer)
    peer.handle->CreateOffer(ok, fail, constraints);
  else
    peer.handle->CreateAnswer(ok, fail, constraints);
  return Await(future, deadline);
}

void SetDescription(Peer &peer, const std::string &sdp, const char *type,
                    bool local, Clock::time_point deadline) {
  auto promise = std::make_shared<std::promise<bool>>();
  auto future = promise->get_future();
  const auto ok = [promise]() { promise->set_value(true); };
  const auto fail = [promise](const char *) { promise->set_value(false); };
  if (local)
    peer.handle->SetLocalDescription(sdp, type, ok, fail);
  else
    peer.handle->SetRemoteDescription(sdp, type, ok, fail);
  if (!Await(future, deadline))
    throw std::runtime_error("set_description_failed");
}

} // namespace

int main() {
  Peer host, controller;
  rtc::scoped_refptr<rtc::RTCPeerConnectionFactory> factory;
  rtc::scoped_refptr<rtc::RTCAudioSource> downlinkSource, uplinkSource;
  rtc::scoped_refptr<rtc::RTCAudioTrack> downlinkTrack, uplinkTrack;
  rtc::scoped_refptr<rtc::RTCRtpTransceiver> hostDownlinkTx, hostMicRecvTx;
  bool sockets = false, library = false, factoryReady = false, success = false;
  bool sentHello = false, sentGate = false;
  std::string failure = "none";
  double rms = 0.0, estHz = 0.0;
  const auto deadline = Clock::now() + std::chrono::seconds(20);

  try {
    WSADATA wsa{};
    sockets = WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
    if (!sockets)
      throw std::runtime_error("winsock_initialize");
    rtc::LibWebRTCLogging::setMinDebugLogLevel(rtc::RTCLoggingSeverity::None);
    library = rtc::LibWebRTC::Initialize();
    if (!library)
      throw std::runtime_error("library_initialize");

    // Production no-audio-devices factory (kDummyAudio + null audio poller).
    factory =
        rtc::LibWebRTC::CreateRTCPeerConnectionFactoryWithoutAudioDevices();
    if (!factory || !(factoryReady = factory->Initialize()))
      throw std::runtime_error("factory_initialize");

    auto constraints = rtc::RTCMediaConstraints::Create();
    rtc::RTCConfiguration config;
    config.offer_to_receive_audio = true;
    config.offer_to_receive_video = false;
    config.tcp_candidate_policy =
        rtc::TcpCandidatePolicy::kTcpCandidatePolicyDisabled;

    host.handle = factory->Create(config, constraints);
    controller.handle = factory->Create(config, constraints);
    if (!host.handle || !controller.handle)
      throw std::runtime_error("peer_create");
    host.handle->RegisterRTCPeerConnectionObserver(&host);
    controller.handle->RegisterRTCPeerConnectionObserver(&controller);

    // 1. Host adds sendonly system-audio transceiver (`screen`).
    rtc::RTCAudioOptions opts;
    opts.echo_cancellation = false;
    opts.auto_gain_control = false;
    opts.noise_suppression = false;
    downlinkSource = factory->CreateAudioSource(
        "host-system-audio", rtc::RTCAudioSource::kCustom, opts);
    downlinkTrack =
        factory->CreateAudioTrack(downlinkSource, "host-system-track");
    auto sendOnlyInit = rtc::RTCRtpTransceiverInit::Create(
        rtc::RTCRtpTransceiverDirection::kSendOnly,
        rtc::vector<rtc::string>(std::vector<rtc::string>{"screen"}), {});
    hostDownlinkTx = host.handle->AddTransceiver(downlinkTrack, sendOnlyInit);

    // 2. Host adds recvonly remote-mic transceiver (`remote-mic`, Opus
    // preferred).
    auto recvOnlyInit = rtc::RTCRtpTransceiverInit::Create(
        rtc::RTCRtpTransceiverDirection::kRecvOnly,
        rtc::vector<rtc::string>(std::vector<rtc::string>{"remote-mic"}), {});
    hostMicRecvTx =
        host.handle->AddTransceiver(rtc::RTCMediaType::AUDIO, recvOnlyInit);
    if (!hostDownlinkTx || !hostMicRecvTx)
      throw std::runtime_error("transceiver_create");

    auto rxCodecs =
        factory->GetRtpReceiverCapabilities(rtc::RTCMediaType::AUDIO)->codecs();
    std::vector<rtc::scoped_refptr<rtc::RTCRtpCodecCapability>> opus;
    for (size_t i = 0; i < rxCodecs.size(); ++i) {
      if (rxCodecs[i]->mime_type().std_string() == "audio/opus")
        opus.push_back(rxCodecs[i]);
    }
    if (opus.empty())
      throw std::runtime_error("opus_unavailable");
    hostMicRecvTx->SetCodecPreferences(opus);

    // 3. Host creates in-band remote-mic DataChannel (negotiated = false).
    rtc::RTCDataChannelInit dcInit;
    dcInit.ordered = true;
    dcInit.reliable = true;
    dcInit.negotiated = false;
    dcInit.id = -1;
    host.micDc =
        std::make_unique<DataChannelObserver>(host.handle->CreateDataChannel(
            nexting::virtual_mic::kChannelLabel, &dcInit));

    // 4. Offer/Answer negotiation; Controller attaches custom 440 Hz mic track
    // to the
    //    transceiver corresponding to Host's recvonly m-line.
    const auto offer = CreateDescription(host, true, constraints, deadline);
    SetDescription(host, offer, "offer", true, deadline);
    SetDescription(controller, offer, "offer", false, deadline);

    uplinkSource = factory->CreateAudioSource(
        "controller-mic", rtc::RTCAudioSource::kCustom, opts);
    uplinkTrack =
        factory->CreateAudioTrack(uplinkSource, "controller-mic-track");
    if (!uplinkSource || !uplinkTrack)
      throw std::runtime_error("uplink_track_create");

    // Parse the `a=mid:` of Host's `a=recvonly` audio m-line from offer SDP.
    std::string recvOnlyMid;
    {
      bool inAudio = false;
      bool sawRecvOnly = false;
      std::string sectionMid;
      size_t pos = 0;
      while (pos < offer.size()) {
        size_t end = offer.find('\n', pos);
        if (end == std::string::npos)
          end = offer.size();
        std::string line = offer.substr(pos, end - pos);
        if (!line.empty() && line.back() == '\r')
          line.pop_back();
        if (line.rfind("m=", 0) == 0) {
          if (inAudio && sawRecvOnly && !sectionMid.empty())
            recvOnlyMid = sectionMid;
          inAudio = (line.rfind("m=audio ", 0) == 0);
          sawRecvOnly = false;
          sectionMid.clear();
        } else if (inAudio) {
          if (line.rfind("a=mid:", 0) == 0)
            sectionMid = line.substr(6);
          else if (line == "a=recvonly")
            sawRecvOnly = true;
        }
        pos = end + 1;
      }
      if (inAudio && sawRecvOnly && !sectionMid.empty())
        recvOnlyMid = sectionMid;
    }
    if (recvOnlyMid.empty())
      throw std::runtime_error("recvonly_mid_missing_in_offer");

    auto ctrlTransceivers = controller.handle->transceivers();
    bool attachedUplink = false;
    for (size_t i = 0; i < ctrlTransceivers.size(); ++i) {
      auto tx = ctrlTransceivers[i];
      if (tx->media_type() != rtc::RTCMediaType::AUDIO)
        continue;
      if (tx->mid().std_string() == recvOnlyMid) {
        (void)tx->SetDirectionWithError(
            rtc::RTCRtpTransceiverDirection::kSendOnly);
        if (!tx->sender()->set_track(uplinkTrack))
          throw std::runtime_error("set_uplink_track_failed");
        attachedUplink = true;
        break;
      }
    }
    if (!attachedUplink)
      throw std::runtime_error("recvonly_transceiver_not_found");

    const auto answer =
        CreateDescription(controller, false, constraints, deadline);
    SetDescription(controller, answer, "answer", true, deadline);
    SetDescription(host, answer, "answer", false, deadline);

    // 5. Pump 440 Hz mono 48 kHz PCM from Controller -> Host + silence downlink
    // Host -> Controller.
    const std::array<int16_t, 480> silence{};
    std::array<int16_t, 480> tone{};
    uint64_t sampleIdx = 0;
    const auto minEnd = Clock::now() + std::chrono::seconds(3);
    auto next = Clock::now();

    while (Clock::now() < deadline &&
           (Clock::now() < minEnd ||
            host.audioSink.audibleCallbacks.load() < 30)) {
      host.DeliverCandidates(controller);
      controller.DeliverCandidates(host);

      if (!sentHello && host.micDc && host.micDc->open.load()) {
        nexting::virtual_mic::HelloMessage hello;
        hello.driverState = nexting::virtual_mic::DriverState::Ready;
        if (const auto frame = nexting::virtual_mic::EncodeHello(hello)) {
          sentHello = host.micDc->SendBinary(*frame);
        }
      }
      if (!sentGate && controller.micDc && controller.micDc->open.load()) {
        nexting::virtual_mic::GateMessage gate{
            "uplink-test-1", true, nexting::virtual_mic::GateMode::Ptt,
            std::nullopt, std::nullopt};
        if (const auto frame = nexting::virtual_mic::EncodeGate(gate)) {
          sentGate = controller.micDc->SendBinary(*frame);
        }
      }

      for (size_t i = 0; i < tone.size(); ++i, ++sampleIdx) {
        tone[i] = static_cast<int16_t>(
            std::sin(2.0 * kPi * 440.0 * static_cast<double>(sampleIdx) /
                     48000.0) *
            16000.0);
      }
      downlinkSource->CaptureFrame(silence.data(), 16, 48000, 1,
                                   silence.size());
      uplinkSource->CaptureFrame(tone.data(), 16, 48000, 1, tone.size());

      next += std::chrono::milliseconds(10);
      std::this_thread::sleep_until(next);
    }

    const uint64_t totalFrames = host.audioSink.frames.load();
    if (totalFrames > 0) {
      std::lock_guard<std::mutex> lock(host.audioSink.statsMutex);
      rms = std::sqrt(host.audioSink.sumSq / static_cast<double>(totalFrames));
      const double sec = static_cast<double>(totalFrames) / 48000.0;
      if (sec > 0.0)
        estHz =
            (static_cast<double>(host.audioSink.zeroCrossings.load()) / 2.0) /
            sec;
    }

    const bool dcOk = sentHello && sentGate && host.micDc &&
                      host.micDc->validFrames.load() >= 1 && controller.micDc &&
                      controller.micDc->validFrames.load() >= 1;
    const bool audioOk = host.connected.load() && controller.connected.load() &&
                         host.audioSink.audibleCallbacks.load() >= 30 &&
                         rms > 0.10 && estHz >= 380.0 && estHz <= 500.0;
    success = dcOk && audioOk;
    if (!success)
      failure = !dcOk ? "remote_mic_dc_failed" : "uplink_opus_decode_failed";
  } catch (const std::exception &err) {
    failure = err.what();
  }

  host.Close(factory);
  controller.Close(factory);
  hostDownlinkTx = nullptr;
  hostMicRecvTx = nullptr;
  downlinkTrack = nullptr;
  downlinkSource = nullptr;
  uplinkTrack = nullptr;
  uplinkSource = nullptr;
  if (factoryReady)
    factory->Terminate();
  factory = nullptr;
  if (library)
    rtc::LibWebRTC::Terminate();
  if (sockets)
    WSACleanup();

  const nlohmann::json receipt = {
      {"version", 1},
      {"type", "audioUplinkPhase40"},
      {"success", success},
      {"withoutAudioDevicesFactory", true},
      {"decodedCallbacks", host.audioSink.callbacks.load()},
      {"audibleCallbacks", host.audioSink.audibleCallbacks.load()},
      {"decodedFrames", host.audioSink.frames.load()},
      {"rms", rms},
      {"estimatedHz", estHz},
      {"sentHello", sentHello},
      {"sentGate", sentGate},
      {"error", failure},
  };
  std::puts(receipt.dump().c_str());
  return success ? 0 : 1;
}
