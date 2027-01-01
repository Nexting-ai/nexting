#include "screen_lock.hpp"

#include <unistd.h>
#include <memory>

namespace nexting::linux_remote {
namespace {

using Variant = std::unique_ptr<GVariant, decltype(&g_variant_unref)>;
Variant own(GVariant* v) { return Variant(v, g_variant_unref); }

constexpr int kDbusTimeoutMs = 1500;
constexpr char kLogindBus[] = "org.freedesktop.login1";
constexpr char kLogindPath[] = "/org/freedesktop/login1";
constexpr char kLogindManager[] = "org.freedesktop.login1.Manager";
constexpr char kLogindSession[] = "org.freedesktop.login1.Session";

bool readSessionBoolProp(GDBusConnection* conn, const std::string& path, const char* prop) {
  auto res = own(g_dbus_connection_call_sync(
      conn, kLogindBus, path.c_str(), "org.freedesktop.DBus.Properties", "Get",
      g_variant_new("(ss)", kLogindSession, prop), G_VARIANT_TYPE("(v)"),
      G_DBUS_CALL_FLAGS_NONE, kDbusTimeoutMs, nullptr, nullptr));
  if (!res) return false;
  auto boxed = own(g_variant_get_child_value(res.get(), 0));
  auto inner = own(g_variant_get_variant(boxed.get()));
  return g_variant_is_of_type(inner.get(), G_VARIANT_TYPE_BOOLEAN) &&
         g_variant_get_boolean(inner.get());
}

std::string readSessionStringProp(GDBusConnection* conn, const std::string& path, const char* prop) {
  auto res = own(g_dbus_connection_call_sync(
      conn, kLogindBus, path.c_str(), "org.freedesktop.DBus.Properties", "Get",
      g_variant_new("(ss)", kLogindSession, prop), G_VARIANT_TYPE("(v)"),
      G_DBUS_CALL_FLAGS_NONE, kDbusTimeoutMs, nullptr, nullptr));
  if (!res) return {};
  auto boxed = own(g_variant_get_child_value(res.get(), 0));
  auto inner = own(g_variant_get_variant(boxed.get()));
  if (!g_variant_is_of_type(inner.get(), G_VARIANT_TYPE_STRING)) return {};
  const char* str = g_variant_get_string(inner.get(), nullptr);
  return str ? std::string(str) : std::string();
}

}  // namespace

LinuxScreenLockMonitor::LinuxScreenLockMonitor(std::function<void(bool locked)> onLockedChanged)
    : onLockedChanged_(std::move(onLockedChanged)) {
  initLogind();
  initScreenSaver();
}

LinuxScreenLockMonitor::~LinuxScreenLockMonitor() {
  if (systemBus_) {
    if (logindPropsSub_) g_dbus_connection_signal_unsubscribe(systemBus_, logindPropsSub_);
    if (logindLockSub_) g_dbus_connection_signal_unsubscribe(systemBus_, logindLockSub_);
    if (logindUnlockSub_) g_dbus_connection_signal_unsubscribe(systemBus_, logindUnlockSub_);
    g_object_unref(systemBus_);
  }
  if (sessionBus_) {
    if (gnomeSaverSub_) g_dbus_connection_signal_unsubscribe(sessionBus_, gnomeSaverSub_);
    if (fdoSaverSub_) g_dbus_connection_signal_unsubscribe(sessionBus_, fdoSaverSub_);
    g_object_unref(sessionBus_);
  }
}

void LinuxScreenLockMonitor::setLocked(bool locked) {
  if (locked_ == locked) return;
  locked_ = locked;
  if (onLockedChanged_) onLockedChanged_(locked_);
}

void LinuxScreenLockMonitor::initLogind() {
  systemBus_ = g_bus_get_sync(G_BUS_TYPE_SYSTEM, nullptr, nullptr);
  if (!systemBus_) return;

  // 1) Try GetSessionByPID(getpid()) first.
  auto byPid = own(g_dbus_connection_call_sync(
      systemBus_, kLogindBus, kLogindPath, kLogindManager, "GetSessionByPID",
      g_variant_new("(u)", static_cast<guint32>(getpid())), G_VARIANT_TYPE("(o)"),
      G_DBUS_CALL_FLAGS_NONE, kDbusTimeoutMs, nullptr, nullptr));
  if (byPid) {
    const char* path = nullptr;
    g_variant_get(byPid.get(), "(&o)", &path);
    if (path && *path) {
      const std::string candidate(path);
      const std::string cls = readSessionStringProp(systemBus_, candidate, "Class");
      const std::string type = readSessionStringProp(systemBus_, candidate, "Type");
      if (cls == "user" && (type == "wayland" || type == "x11")) {
        sessionPath_ = candidate;
      }
    }
  }

  // 2) Fallback: find the user's active graphical session via ListSessions.
  if (sessionPath_.empty()) {
    auto list = own(g_dbus_connection_call_sync(
        systemBus_, kLogindBus, kLogindPath, kLogindManager, "ListSessions", nullptr,
        G_VARIANT_TYPE("(a(susso))"), G_DBUS_CALL_FLAGS_NONE, kDbusTimeoutMs, nullptr, nullptr));
    if (list) {
      auto arr = own(g_variant_get_child_value(list.get(), 0));
      const gsize n = g_variant_n_children(arr.get());
      const guint32 myUid = static_cast<guint32>(getuid());
      for (gsize i = 0; i < n; ++i) {
        auto item = own(g_variant_get_child_value(arr.get(), i));
        const char* sid = nullptr;
        guint32 uid = 0;
        const char* user = nullptr;
        const char* seat = nullptr;
        const char* path = nullptr;
        g_variant_get(item.get(), "(&su&s&s&o)", &sid, &uid, &user, &seat, &path);
        if (uid != myUid || !path || !*path) continue;
        const std::string candidate(path);
        const std::string type = readSessionStringProp(systemBus_, candidate, "Type");
        if (type == "wayland" || type == "x11") {
          const bool active = readSessionBoolProp(systemBus_, candidate, "Active");
          sessionPath_ = candidate;
          if (active) break;
        }
      }
    }
  }

  if (sessionPath_.empty()) return;

  locked_ = readSessionBoolProp(systemBus_, sessionPath_, "LockedHint");

  logindPropsSub_ = g_dbus_connection_signal_subscribe(
      systemBus_, kLogindBus, "org.freedesktop.DBus.Properties", "PropertiesChanged",
      sessionPath_.c_str(), kLogindSession, G_DBUS_SIGNAL_FLAGS_NONE,
      onLogindPropsChanged, this, nullptr);
  logindLockSub_ = g_dbus_connection_signal_subscribe(
      systemBus_, kLogindBus, kLogindSession, "Lock", sessionPath_.c_str(), nullptr,
      G_DBUS_SIGNAL_FLAGS_NONE, onLogindLock, this, nullptr);
  logindUnlockSub_ = g_dbus_connection_signal_subscribe(
      systemBus_, kLogindBus, kLogindSession, "Unlock", sessionPath_.c_str(), nullptr,
      G_DBUS_SIGNAL_FLAGS_NONE, onLogindUnlock, this, nullptr);
}

void LinuxScreenLockMonitor::initScreenSaver() {
  sessionBus_ = g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, nullptr);
  if (!sessionBus_) return;

  gnomeSaverSub_ = g_dbus_connection_signal_subscribe(
      sessionBus_, "org.gnome.ScreenSaver", "org.gnome.ScreenSaver", "ActiveChanged",
      "/org/gnome/ScreenSaver", nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
      onScreenSaverActiveChanged, this, nullptr);
  fdoSaverSub_ = g_dbus_connection_signal_subscribe(
      sessionBus_, "org.freedesktop.ScreenSaver", "org.freedesktop.ScreenSaver", "ActiveChanged",
      "/ScreenSaver", nullptr, G_DBUS_SIGNAL_FLAGS_NONE,
      onScreenSaverActiveChanged, this, nullptr);

  // Query initial ScreenSaver active state if not already known locked.
  if (!locked_) {
    auto res = own(g_dbus_connection_call_sync(
        sessionBus_, "org.freedesktop.ScreenSaver", "/ScreenSaver",
        "org.freedesktop.ScreenSaver", "GetActive", nullptr, G_VARIANT_TYPE("(b)"),
        G_DBUS_CALL_FLAGS_NONE, 800, nullptr, nullptr));
    if (res) {
      gboolean active = FALSE;
      g_variant_get(res.get(), "(b)", &active);
      if (active) locked_ = true;
    }
  }
}

void LinuxScreenLockMonitor::onLogindPropsChanged(GDBusConnection*, const gchar*, const gchar*,
                                                  const gchar*, const gchar*, GVariant* parameters,
                                                  gpointer data) {
  if (!parameters || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(sa{sv}as)"))) return;
  auto changed = own(g_variant_get_child_value(parameters, 1));
  gboolean hint = FALSE;
  if (g_variant_lookup(changed.get(), "LockedHint", "b", &hint)) {
    static_cast<LinuxScreenLockMonitor*>(data)->setLocked(hint != FALSE);
  }
}

void LinuxScreenLockMonitor::onLogindLock(GDBusConnection*, const gchar*, const gchar*,
                                          const gchar*, const gchar*, GVariant*, gpointer data) {
  static_cast<LinuxScreenLockMonitor*>(data)->setLocked(true);
}

void LinuxScreenLockMonitor::onLogindUnlock(GDBusConnection*, const gchar*, const gchar*,
                                            const gchar*, const gchar*, GVariant*, gpointer data) {
  static_cast<LinuxScreenLockMonitor*>(data)->setLocked(false);
}

void LinuxScreenLockMonitor::onScreenSaverActiveChanged(GDBusConnection*, const gchar*,
                                                        const gchar*, const gchar*, const gchar*,
                                                        GVariant* parameters, gpointer data) {
  if (!parameters || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(b)"))) return;
  gboolean active = FALSE;
  g_variant_get(parameters, "(b)", &active);
  static_cast<LinuxScreenLockMonitor*>(data)->setLocked(active != FALSE);
}

}  // namespace nexting::linux_remote
