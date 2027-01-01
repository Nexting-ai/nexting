#pragma once

namespace nexting::linux_remote {

struct PeerCapabilities {
  bool files;
  bool video;
  bool audio;
  bool mic;
};

PeerCapabilities peerCapabilities();
int servePeer();

}  // namespace nexting::linux_remote
