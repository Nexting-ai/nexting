#pragma once

#include "remote_mic_gate_policy.hpp"

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace nexting::linux_remote {

struct PipeWireSourceInfo {
  uint32_t id = 0;
  std::string name;
  std::string description;
  std::string mediaClass;
  std::string state;
};

struct PipeWireGraphSnapshot {
  bool reachable = false;
  std::optional<uint32_t> nextingNodeId;
  std::string defaultSourceName;
  std::string defaultSourceDescription;
  std::string configuredDefaultSourceName;
  bool consumersActive = false;
  bool defaultInputBusy = false;
  std::vector<PipeWireSourceInfo> sources;
};

// Pure helper exposed for unit testing without running `pw-dump`.
PipeWireGraphSnapshot parsePipeWireDumpJson(const std::string& jsonText, pid_t selfPid);

// Reads /proc/<pid>/stat field 22 (starttime in clock ticks) to guard against PID reuse.
std::optional<uint64_t> readLinuxProcessStartTicks(pid_t pid);

// Returns true iff `pid` exists and (when expectedStartTicks > 0) matches its /proc start time.
bool isLinuxProcessAlive(pid_t pid, uint64_t expectedStartTicks);

// Default path: `$NEXTING_HOME/remote-host/default-input-backup.json` or
// `$HOME/.nexting/remote-host/default-input-backup.json`.
std::string defaultInputBackupPath();

// Secure O_NOFOLLOW + 0600 atomic persistence for default-input crash recovery.
std::optional<nexting::remote_mic::DefaultInputBackup> readDefaultInputBackup(
    const std::string& path = defaultInputBackupPath());
bool writeDefaultInputBackup(const nexting::remote_mic::DefaultInputBackup& backup,
                             const std::string& path = defaultInputBackupPath());
void removeDefaultInputBackup(const std::string& path = defaultInputBackupPath());

// Executes PipeWire graph queries & default-source mutations using `pw-dump`,
// `wpctl`, and `pw-metadata` (all shipped with PipeWire/WirePlumber — zero `pactl`).
class PipeWireControl {
 public:
  PipeWireGraphSnapshot querySnapshot() const;
  bool setDefaultSourceById(uint32_t nodeId, const std::string& nodeName) const;
  bool clearConfiguredDefaultSource() const;
  bool restoreDefaultSource(const std::string& previousNodeName,
                            const PipeWireGraphSnapshot& snapshot) const;
};

// Coordinates temporary PipeWire default-source switching, P1 per-take ownership vs
// manual pin, non-clobber restore, and startup crash recovery for a Linux remote host session.
class LinuxDefaultInputManager {
 public:
  LinuxDefaultInputManager(std::string sessionId,
                           bool autoSwitchEnabled,
                           std::string backupPath = defaultInputBackupPath());
  ~LinuxDefaultInputManager();

  void setAutoSwitchEnabled(bool enabled) { autoSwitchEnabled_ = enabled; }
  bool autoSwitchEnabled() const { return autoSwitchEnabled_; }
  bool temporarySwitchActive() const { return ownership_.temporarySwitchActive(); }
  bool ownedByAutoSwitch() const { return ownership_.ownedByAutoSwitch; }
  bool manualOverridePinned() const { return ownership_.manualOverridePinned; }
  bool shouldArmTailRestore() const { return ownership_.shouldArmTailRestore(); }

  // Recovers any stale backup left by a dead remote-host process.
  static void recoverStaleBackupOnStartup(const std::string& backupPath = defaultInputBackupPath());

  // Refreshes PipeWire snapshot and returns computed hints + latest graph state.
  PipeWireGraphSnapshot refresh(nexting::remote_mic::DriverState driverState,
                                nexting::remote_mic::DefaultInputHints& hintsOut);

  // Evaluates & applies P1 unconditional auto-switch on speak start (`gate.open = true`).
  bool tryAutoSwitch(nexting::remote_mic::DriverState driverState,
                     const PipeWireGraphSnapshot& snapshot);

  // Explicit user-initiated "Switch Temporarily" from host tray/UI (pins until restore or disconnect).
  bool manualSwitch(nexting::remote_mic::DriverState driverState);

  // Restores previous default input if Nexting still owns default.audio.source (non-clobber).
  // When `includeManualPin == false`, preserves an explicit manual override pin.
  bool restoreIfOwned(bool includeManualPin);

 private:
  bool performSwitchToNexting(const PipeWireGraphSnapshot& snapshot,
                              const std::string& previousUID,
                              const std::optional<std::string>& previousName);

  PipeWireControl control_;
  std::string sessionId_;
  std::string backupPath_;
  bool autoSwitchEnabled_ = true;
  nexting::remote_mic::RemoteMicDefaultInputOwnership ownership_;
  bool hasSwitchedAt_ = false;
  std::chrono::steady_clock::time_point lastSwitchedAt_{};
  std::optional<nexting::remote_mic::DefaultInputBackup> ownedBackup_;
};

}  // namespace nexting::linux_remote
