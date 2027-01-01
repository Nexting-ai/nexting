#pragma once

#include <gio/gio.h>

#include <functional>
#include <string>

namespace nexting::linux_remote {

// Monitors Linux desktop screen-lock state via systemd-logind (`LockedHint`,
// `Lock`/`Unlock`) and freedesktop/GNOME ScreenSaver (`ActiveChanged`) over D-Bus.
// Fails open cleanly if buses are unavailable (never crashes or blocks sessions).
class LinuxScreenLockMonitor {
 public:
  explicit LinuxScreenLockMonitor(std::function<void(bool locked)> onLockedChanged);
  ~LinuxScreenLockMonitor();
  LinuxScreenLockMonitor(const LinuxScreenLockMonitor&) = delete;
  LinuxScreenLockMonitor& operator=(const LinuxScreenLockMonitor&) = delete;

  bool isLocked() const { return locked_; }

 private:
  void initLogind();
  void initScreenSaver();
  void setLocked(bool locked);

  static void onLogindPropsChanged(GDBusConnection*, const gchar*, const gchar*, const gchar*,
                                   const gchar*, GVariant* parameters, gpointer data);
  static void onLogindLock(GDBusConnection*, const gchar*, const gchar*, const gchar*,
                           const gchar*, GVariant*, gpointer data);
  static void onLogindUnlock(GDBusConnection*, const gchar*, const gchar*, const gchar*,
                             const gchar*, GVariant*, gpointer data);
  static void onScreenSaverActiveChanged(GDBusConnection*, const gchar*, const gchar*, const gchar*,
                                         const gchar*, GVariant* parameters, gpointer data);

  std::function<void(bool)> onLockedChanged_;
  bool locked_ = false;
  GDBusConnection* systemBus_ = nullptr;
  GDBusConnection* sessionBus_ = nullptr;
  std::string sessionPath_;
  guint logindPropsSub_ = 0;
  guint logindLockSub_ = 0;
  guint logindUnlockSub_ = 0;
  guint gnomeSaverSub_ = 0;
  guint fdoSaverSub_ = 0;
};

}  // namespace nexting::linux_remote
