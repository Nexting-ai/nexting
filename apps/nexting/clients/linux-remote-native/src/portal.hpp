#pragma once

#include <gio/gio.h>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>

namespace nexting::linux_remote {

struct PortalCapabilities {
  bool monitor = false;
  bool keyboard = false;
  bool pointer = false;
  bool clipboard = false;
};

struct PortalStream {
  std::uint32_t node = 0;
  int width = 0;
  int height = 0;
  int fd = -1;
};

class PortalSession {
 public:
  PortalSession();
  ~PortalSession();
  PortalSession(const PortalSession&) = delete;
  PortalSession& operator=(const PortalSession&) = delete;

  PortalCapabilities capabilities() const;
  PortalStream start(bool allowInput, bool requestClipboard = false);
  bool clipboardGranted() const { return clipboardGranted_; }
  GDBusConnection* clipboardConnection() const { return clipboardGranted_ ? connection_ : nullptr; }
  const std::string& clipboardSession() const { return path_; }
  void onFailure(std::function<void()> callback);
  void onInputIdle(std::function<void()> callback);
  bool availableForInput() const;
  bool inputIdle() const;
  void clearQueuedInput();
  bool moveAbsolute(std::uint32_t node, double x, double y);
  bool button(int code, bool down);
  bool scroll(double x, double y);
  bool key(int code, bool down);
  bool keysym(int code, bool down);

 private:
  struct State;
  bool notify(const char* method, GVariant* parameters);
  static void notifyNext(const std::shared_ptr<State>& state);
  static void onNotifyResult(GObject* connection, GAsyncResult* result, gpointer data);
  static void onClosed(GDBusConnection*, const gchar*, const gchar*, const gchar*, const gchar*,
                       GVariant*, gpointer data);
  GVariant* request(const char* interface, const char* method, const char* token,
                    GVariant* parameters, unsigned timeoutMs);
  std::uint32_t property(const char* interface, const char* name) const;

  GDBusConnection* connection_ = nullptr;
  std::string path_;
  int fd_ = -1;
  unsigned closedSubscription_ = 0;
  bool inputGranted_ = false;
  bool clipboardGranted_ = false;
  std::shared_ptr<State> state_;
};

}  // namespace nexting::linux_remote
