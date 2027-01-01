#pragma once

#include <algorithm>
#include <utility>

namespace nexting::linux_remote {

// Wire `pointer.scroll` uses Quartz/AppKit signs (+deltaY reveals content above /
// scrolls up; +deltaX reveals content left / scrolls left). Wayland wl_pointer::axis
// and XDG Desktop Portal NotifyPointerAxis use surface-local motion coordinates
// (+dy scrolls down; +dx scrolls right), so both axes invert.
inline double portalScrollAxis(double wireDelta) {
  const double inverted = -std::clamp(wireDelta, -1024.0, 1024.0);
  return inverted == 0.0 ? 0.0 : inverted;
}

inline std::pair<double, double> portalScrollDelta(double wireX, double wireY) {
  return {portalScrollAxis(wireX), portalScrollAxis(wireY)};
}

}  // namespace nexting::linux_remote
