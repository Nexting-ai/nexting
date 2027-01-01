#pragma once

#include "portal.hpp"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <optional>
#include <set>
#include <string>
#include <string_view>

namespace nexting::linux_remote {

class PortalInput {
 public:
  PortalInput(PortalSession& portal, PortalStream stream, std::string display, std::string session, std::string generation);
  void updateCanvas(int width, int height);
  void apply(std::string_view packet, bool motion, std::uint64_t epoch);
  void release();

 private:
  bool applyAbsolute(const nlohmann::json& event);
  void moveTo(double x, double y);
  void applyKey(const nlohmann::json& event);
  void applyText(const nlohmann::json& event);
  void syncModifiers();

  PortalSession& portal_;
  const PortalStream stream_;
  const std::string display_;
  const std::string session_, generation_;
  int width_ = 0;
  int height_ = 0;
  std::optional<std::uint64_t> reliableSequence_, motionSequence_;
  std::optional<std::pair<double, double>> motionTotals_;
  std::optional<std::pair<double, double>> scrollTotals_;
  double x_, y_;
  std::set<int> heldKeys_, heldButtons_;
  std::set<int> inferredModifiers_;
  unsigned modifierMask_ = 0;
  bool pointPlaced_ = false;
};

}  // namespace nexting::linux_remote
