#include "peer.hpp"
#include "portal.hpp"
#include "terminal_auth.hpp"
#include "virtual_mic.hpp"

#include <gst/app/gstappsink.h>
#include <gst/gst.h>
#include <unistd.h>
#include <chrono>
#include <iostream>
#include <stdexcept>
#include <string_view>

namespace {

void captureSmoke(const nexting::linux_remote::PortalStream& stream) {
  // pipewiresrc takes ownership of its node connection fd.
  const int captureFd = dup(stream.fd);
  if (captureFd < 0) throw std::runtime_error("pipewire_fd_unavailable");
  const auto description = "pipewiresrc fd=" + std::to_string(captureFd) +
      " path=" + std::to_string(stream.node) +
      " ! appsink name=receipt sync=false max-buffers=2 drop=true";
  GError* error = nullptr;
  GstElement* pipeline = gst_parse_launch(description.c_str(), &error);
  if (!pipeline || error) {
    if (pipeline) gst_object_unref(pipeline);
    if (error) g_error_free(error);
    close(captureFd);
    throw std::runtime_error("pipewire_pipeline_unavailable");
  }
  GstElement* sink = gst_bin_get_by_name(GST_BIN(pipeline), "receipt");
  int width = 0;
  int height = 0;
  const auto startedAt = std::chrono::steady_clock::now();
  if (sink && gst_element_set_state(pipeline, GST_STATE_PLAYING) != GST_STATE_CHANGE_FAILURE) {
    if (GstSample* sample = gst_app_sink_try_pull_sample(GST_APP_SINK(sink), 12 * GST_SECOND)) {
      if (auto* caps = gst_sample_get_caps(sample)) {
        if (const auto* structure = gst_caps_get_structure(caps, 0)) {
          gst_structure_get_int(structure, "width", &width);
          gst_structure_get_int(structure, "height", &height);
        }
      }
      gst_sample_unref(sample);
    }
  }
  const auto firstFrameMs = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now() - startedAt).count();
  gst_element_set_state(pipeline, GST_STATE_NULL);
  if (sink) gst_object_unref(sink);
  gst_object_unref(pipeline);
  if (width <= 0 || height <= 0) throw std::runtime_error("pipewire_frame_missing");
  std::cout << "{\"firstFrameMs\":" << firstFrameMs << ",\"width\":" << width
            << ",\"height\":" << height << "}\n";
}

}  // namespace

int main(int argc, char** argv) {
  if (argc != 2) return 64;
  const std::string_view mode(argv[1]);
  if (mode != "--terminal-capabilities" && mode != "--probe" && mode != "--capture-smoke" && mode != "--serve" && mode != "--clipboard-probe") return 64;
  try {
    if (mode == "--serve") return nexting::linux_remote::servePeer();
    GError* gstError = nullptr;
    if (!gst_init_check(nullptr, nullptr, &gstError)) {
      if (gstError) g_error_free(gstError);
      throw std::runtime_error("gstreamer_init_failed");
    }
    if (mode == "--terminal-capabilities") {
      const auto peer = nexting::linux_remote::peerCapabilities();
      const auto auth = nexting::linux_remote::terminalAuthCapabilities();
      const bool host = peer.files && auth.host;
      const bool controller = peer.files && auth.controller;
      const bool nativePassword = host || controller;
      std::cout << std::boolalpha << "{\"schema\":1,\"host\":" << host
                << ",\"controller\":" << controller
                << ",\"nativePassword\":" << nativePassword << "}\n";
      return 0;
    }
    if (mode == "--probe") {
      nexting::linux_remote::PortalCapabilities available;
      try {
        nexting::linux_remote::PortalSession portal;
        available = portal.capabilities();
      } catch (const std::runtime_error&) {
        // File-only transport is independent of the graphical session bus.
      }
      const auto peer = nexting::linux_remote::peerCapabilities();
      const auto auth = nexting::linux_remote::terminalAuthCapabilities();
      const bool terminalHost = peer.files && auth.host;
      bool pipewireSocket = false;
      bool pipewireSink = false;
      const bool pipewireReady =
          nexting::linux_remote::LinuxVirtualMicPipeline::probePipeWireReady(&pipewireSocket, &pipewireSink);
      const bool micAvailable = peer.mic && pipewireReady;
      std::cout << std::boolalpha << "{\"monitor\":" << available.monitor
                << ",\"keyboard\":" << available.keyboard << ",\"pointer\":" << available.pointer
                << ",\"clipboard\":" << available.clipboard
                << ",\"peer\":" << peer.files << ",\"files\":" << peer.files
                << ",\"video\":" << (peer.video && available.monitor)
                << ",\"audio\":" << peer.audio
                << ",\"input\":" << (peer.video && available.monitor && available.keyboard && available.pointer)
                << ",\"terminal\":" << terminalHost
                << ",\"mic\":{\"available\":" << micAvailable
                << ",\"backend\":\"pipewire\",\"pipewireSocket\":" << pipewireSocket
                << ",\"pipewireSink\":" << pipewireSink << "}}\n";
      return 0;
    }
    nexting::linux_remote::PortalSession portal;
    if (mode == "--clipboard-probe") {
      (void)portal.start(false, true);
      std::cout << std::boolalpha << "{\"clipboardGranted\":" << portal.clipboardGranted()
                << ",\"inputGranted\":" << portal.availableForInput() << "}\n";
    } else captureSmoke(portal.start(false));
    return 0;
  } catch (const std::runtime_error& error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
