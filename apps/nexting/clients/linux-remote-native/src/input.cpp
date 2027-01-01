#include "input.hpp"
#include "scroll_axis.hpp"

#include <linux/input-event-codes.h>

#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace nexting::linux_remote {
namespace {

using Json = nlohmann::json;

// The shared protocol uses Carbon virtual keys regardless of controller OS.
int evdevKey(unsigned code) {
  constexpr std::pair<unsigned, int> keys[] = {
      {0, KEY_A}, {1, KEY_S}, {2, KEY_D}, {3, KEY_F}, {4, KEY_H}, {5, KEY_G}, {6, KEY_Z}, {7, KEY_X},
      {8, KEY_C}, {9, KEY_V}, {10, KEY_102ND}, {11, KEY_B}, {12, KEY_Q}, {13, KEY_W}, {14, KEY_E}, {15, KEY_R},
      {16, KEY_Y}, {17, KEY_T}, {18, KEY_1}, {19, KEY_2}, {20, KEY_3}, {21, KEY_4}, {22, KEY_6}, {23, KEY_5},
      {24, KEY_EQUAL}, {25, KEY_9}, {26, KEY_7}, {27, KEY_MINUS}, {28, KEY_8}, {29, KEY_0},
      {30, KEY_RIGHTBRACE}, {31, KEY_O}, {32, KEY_U}, {33, KEY_LEFTBRACE}, {34, KEY_I}, {35, KEY_P},
      {36, KEY_ENTER}, {37, KEY_L}, {38, KEY_J}, {39, KEY_APOSTROPHE}, {40, KEY_K}, {41, KEY_SEMICOLON},
      {42, KEY_BACKSLASH}, {43, KEY_COMMA}, {44, KEY_SLASH}, {45, KEY_N}, {46, KEY_M}, {47, KEY_DOT},
      {48, KEY_TAB}, {49, KEY_SPACE}, {50, KEY_GRAVE}, {51, KEY_BACKSPACE}, {53, KEY_ESC},
      {54, KEY_RIGHTMETA}, {55, KEY_LEFTMETA}, {56, KEY_LEFTSHIFT}, {57, KEY_CAPSLOCK},
      {58, KEY_LEFTALT}, {59, KEY_LEFTCTRL}, {60, KEY_RIGHTSHIFT}, {61, KEY_RIGHTALT}, {62, KEY_RIGHTCTRL},
      {64, KEY_F17}, {65, KEY_KPDOT}, {67, KEY_KPASTERISK}, {69, KEY_KPPLUS}, {71, KEY_NUMLOCK},
      {75, KEY_KPSLASH}, {76, KEY_KPENTER}, {78, KEY_KPMINUS}, {79, KEY_F18}, {80, KEY_F19},
      {81, KEY_KPEQUAL}, {82, KEY_KP0}, {83, KEY_KP1}, {84, KEY_KP2}, {85, KEY_KP3},
      {86, KEY_KP4}, {87, KEY_KP5}, {88, KEY_KP6}, {89, KEY_KP7}, {90, KEY_F20}, {91, KEY_KP8}, {92, KEY_KP9},
      {96, KEY_F5}, {97, KEY_F6}, {98, KEY_F7}, {99, KEY_F3}, {100, KEY_F8}, {101, KEY_F9},
      {103, KEY_F11}, {105, KEY_F13}, {106, KEY_F16}, {107, KEY_F14}, {109, KEY_F10}, {111, KEY_F12},
      {113, KEY_F15}, {114, KEY_INSERT}, {115, KEY_HOME}, {116, KEY_PAGEUP}, {117, KEY_DELETE},
      {118, KEY_F4}, {119, KEY_END}, {120, KEY_F2}, {121, KEY_PAGEDOWN}, {122, KEY_F1},
      {123, KEY_LEFT}, {124, KEY_RIGHT}, {125, KEY_DOWN}, {126, KEY_UP},
  };
  for (const auto& [carbon, evdev] : keys) if (carbon == code) return evdev;
  return 0;
}

struct Modifier {
  unsigned mask;
  int left;
  int right;
};

constexpr Modifier kModifiers[] = {
    {1, KEY_LEFTSHIFT, KEY_RIGHTSHIFT},
    {2, KEY_LEFTCTRL, KEY_RIGHTCTRL},
    {4, KEY_LEFTALT, KEY_RIGHTALT},
    {8, KEY_LEFTMETA, KEY_RIGHTMETA},
};

uint64_t integer(const Json& value) {
  if (!(value.is_number_unsigned() || (value.is_number_integer() && value.get<int64_t>() >= 0))) {
    throw std::invalid_argument("input_integer");
  }
  return value.get<uint64_t>();
}

double real(const Json& row, const char* key) {
  const auto value = row.at(key).get<double>();
  if (!std::isfinite(value) || std::abs(value) > 1e9) throw std::invalid_argument("input_number");
  return value;
}

bool hasValue(const Json& row, const char* key) {
  return row.contains(key) && !row.at(key).is_null();
}

}  // namespace

PortalInput::PortalInput(PortalSession& portal, PortalStream stream, std::string display,
                         std::string session, std::string generation)
    : portal_(portal), stream_(stream), display_(std::move(display)), session_(std::move(session)),
      generation_(std::move(generation)),
      x_(stream.width / 2.0), y_(stream.height / 2.0) {}

void PortalInput::updateCanvas(int width, int height) {
  width_ = width;
  height_ = height;
}

void PortalInput::apply(std::string_view packet, bool motion, uint64_t epoch) {
  if (!portal_.availableForInput() || width_ <= 0 || height_ <= 0) return;
  try {
    const auto event = Json::parse(packet, [](int depth, Json::parse_event_t, Json&) {
      if (depth > 12) throw std::invalid_argument("input_depth");
      return true;
    });
    if (!event.is_object() || integer(event.at("inputEpoch")) != epoch ||
        (hasValue(event, "displayId") && event.at("displayId") != display_)) return;
    const auto kind = event.at("kind").get<std::string>();
    if (hasValue(event, "generation") && event.at("generation") != generation_ &&
        event.at("generation") != session_) return;
    if (motion != (kind == "pointer.move" || kind == "pointer.absolute" || kind == "pointer.scroll")) return;
    auto& last = motion ? motionSequence_ : reliableSequence_;
    const auto sequence = integer(event.at("sequence"));
    if (last && sequence <= *last) return;
    last = sequence;
    if (kind == "pointer.move") {
      double dx = real(event, "deltaX");
      double dy = real(event, "deltaY");
      if (hasValue(event, "motionX") || hasValue(event, "motionY")) {
        const std::pair<double, double> totals{real(event, "motionX"), real(event, "motionY")};
        if (motionTotals_) {
          dx = totals.first - motionTotals_->first;
          dy = totals.second - motionTotals_->second;
        }
        motionTotals_ = totals;
      }
      // Keep relative control inside the shared surface. GNOME's relative
      // notification can cross into other monitors that the user didn't share.
      moveTo(x_ + dx * stream_.width / width_, y_ + dy * stream_.height / height_);
    } else if (kind == "pointer.absolute") {
      applyAbsolute(event);
    } else if (kind == "pointer.scroll") {
      double travelX = real(event, "deltaX");
      double travelY = real(event, "deltaY");
      if (hasValue(event, "motionX") || hasValue(event, "motionY")) {
        // Totals make up for a lost disposable packet; a repeated total adds nothing.
        const std::pair<double, double> totals{real(event, "motionX"), real(event, "motionY")};
        if (scrollTotals_) {
          travelX = totals.first - scrollTotals_->first;
          travelY = totals.second - scrollTotals_->second;
        }
        scrollTotals_ = totals;
      }
      if (travelX == 0 && travelY == 0) return;
      const auto [dx, dy] = portalScrollDelta(travelX, travelY);
      moveTo(x_, y_);
      if (pointPlaced_) portal_.scroll(dx, dy);
    } else if (kind == "pointer.button") {
      const auto button = event.at("button").get<std::string>();
      const auto code = button == "left" ? BTN_LEFT : button == "right" ? BTN_RIGHT : button == "middle" ? BTN_MIDDLE : 0;
      const auto down = event.at("isDown").get<bool>();
      if (!code || (heldButtons_.count(code) != 0) == down) return;
      if (hasValue(event, "positionX") || hasValue(event, "normalizedX")) {
        if (!applyAbsolute(event) && down) return;
      } else {
        moveTo(x_, y_);
      }
      if (pointPlaced_ && portal_.button(code, down)) {
        if (down) heldButtons_.insert(code); else heldButtons_.erase(code);
      }
    } else if (kind == "keyboard.key") {
      applyKey(event);
    } else if (kind == "keyboard.text") {
      applyText(event);
    } else if (kind == "input.releasedState" && hasValue(event, "generation")) {
      const auto motionSequence = motionSequence_;
      release();
      reliableSequence_ = sequence;
      motionSequence_ = motionSequence;
    }
  } catch (const std::exception&) {
    // Unknown or malformed remote input never acquires portal authority.
  }
}

bool PortalInput::applyAbsolute(const Json& event) {
  if (hasValue(event, "normalizedX") || hasValue(event, "normalizedY")) {
    const double x = real(event, "normalizedX"), y = real(event, "normalizedY");
    if (x < 0 || x > 1 || y < 0 || y > 1) return false;
    moveTo(x * stream_.width, y * stream_.height);
  } else {
    const double x = real(event, "positionX"), y = real(event, "positionY");
    moveTo(x * stream_.width / width_, y * stream_.height / height_);
  }
  return pointPlaced_;
}

void PortalInput::moveTo(double x, double y) {
  x_ = std::clamp(x, 0.0, stream_.width - 1.0);
  y_ = std::clamp(y, 0.0, stream_.height - 1.0);
  pointPlaced_ = portal_.moveAbsolute(stream_.node, x_, y_);
}

void PortalInput::applyKey(const Json& event) {
  const auto code = integer(event.at("keyCode"));
  const int native = code <= 126 ? evdevKey(static_cast<unsigned>(code)) : 0;
  const auto down = event.at("isDown").get<bool>();
  if (!native) return;
  if (down) {
    if (heldKeys_.size() >= 32 || heldKeys_.count(native)) return;
    const auto& metadata = event.at("modifiers");
    const auto mask = integer(metadata.is_object() ? metadata.at("rawValue") : metadata);
    if (mask > 63) return;
    modifierMask_ = static_cast<unsigned>(mask);
    heldKeys_.insert(native);
    syncModifiers();
    portal_.key(native, true);
  } else if (heldKeys_.erase(native)) {
    portal_.key(native, false);
    const auto& metadata = event.at("modifiers");
    const auto mask = integer(metadata.is_object() ? metadata.at("rawValue") : metadata);
    modifierMask_ = mask <= 63 ? static_cast<unsigned>(mask) : 0;
    syncModifiers();
  }
}

void PortalInput::applyText(const Json& event) {
  const auto text = event.at("text").get<std::string>();
  if (text.empty() || text.size() > 256 || text.find('\0') != std::string::npos ||
      !g_utf8_validate(text.data(), text.size(), nullptr) ||
      g_utf8_strlen(text.data(), text.size()) > 32) return;
  for (const char* cursor = text.c_str(); *cursor; cursor = g_utf8_next_char(cursor)) {
    const auto code = g_utf8_get_char(cursor);
    if (g_unichar_iscntrl(code)) continue;
    const auto symbol = static_cast<int>(code <= 0xff ? code : 0x01000000U | code);
    if (!portal_.keysym(symbol, true) || !portal_.keysym(symbol, false)) return;
  }
}

void PortalInput::syncModifiers() {
  for (const auto& modifier : kModifiers) {
    const bool explicitKey = heldKeys_.count(modifier.left) || heldKeys_.count(modifier.right);
    const bool want = (modifierMask_ & modifier.mask) != 0 && !explicitKey;
    if (inferredModifiers_.count(modifier.left) && !want) {
      portal_.key(modifier.left, false);
      inferredModifiers_.erase(modifier.left);
    } else if (want && !inferredModifiers_.count(modifier.left) && portal_.key(modifier.left, true)) {
      inferredModifiers_.insert(modifier.left);
    }
  }
}

void PortalInput::release() {
  for (int code : heldKeys_) portal_.key(code, false);
  for (int code : inferredModifiers_) portal_.key(code, false);
  for (int code : heldButtons_) portal_.button(code, false);
  heldKeys_.clear();
  inferredModifiers_.clear();
  heldButtons_.clear();
  modifierMask_ = 0;
  reliableSequence_.reset();
  motionSequence_.reset();
  motionTotals_.reset();
  scrollTotals_.reset();
  pointPlaced_ = false;
}

}  // namespace nexting::linux_remote
