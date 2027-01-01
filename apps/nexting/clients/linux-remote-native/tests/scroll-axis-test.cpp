#include "../src/scroll_axis.hpp"

#include <cassert>
#include <cmath>
#include <iostream>

int main() {
  using nexting::linux_remote::portalScrollDelta;

  // Desktop/mobile scroll down sends Quartz wire deltaY < 0 -> Wayland NotifyPointerAxis dy > 0.
  {
    const auto [dx, dy] = portalScrollDelta(0.0, -40.0);
    assert(dx == 0.0 && !std::signbit(dx));
    assert(dy == 40.0);
  }
  // Scroll up sends Quartz wire deltaY > 0 -> Wayland dy < 0.
  {
    const auto [dx, dy] = portalScrollDelta(0.0, 40.0);
    assert(dx == 0.0 && !std::signbit(dx));
    assert(dy == -40.0);
  }
  // Scroll right sends Quartz wire deltaX < 0 -> Wayland dx > 0; left sends deltaX > 0 -> dx < 0.
  {
    const auto [rightX, rightY] = portalScrollDelta(-15.0, 0.0);
    assert(rightX == 15.0);
    assert(rightY == 0.0 && !std::signbit(rightY));
    const auto [leftX, leftY] = portalScrollDelta(15.0, 0.0);
    assert(leftX == -15.0);
    assert(leftY == 0.0 && !std::signbit(leftY));
  }
  // Both-axis clamping and -0.0 normalization.
  {
    const auto [dx, dy] = portalScrollDelta(5000.0, -5000.0);
    assert(dx == -1024.0);
    assert(dy == 1024.0);
    const auto [zx, zy] = portalScrollDelta(-0.0, 0.0);
    assert(zx == 0.0 && !std::signbit(zx));
    assert(zy == 0.0 && !std::signbit(zy));
  }

  std::cout << "scroll-axis-test: Quartz -> Wayland NotifyPointerAxis sign inversion, clamping, and zero normalization passed\n";
  return 0;
}
