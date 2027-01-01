#include "pipewire_control.hpp"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <poll.h>
#include <sstream>
#include <sys/stat.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#include <unordered_map>

namespace nexting::linux_remote {
namespace {

using Json = nlohmann::json;

struct CommandOutput {
  bool ok = false;
  int exitCode = -1;
  std::string stdoutText;
};

constexpr size_t kMaxCommandBytes = 2 * 1024 * 1024;  // 2 MiB max pw-dump snapshot

CommandOutput runBoundedCommand(const std::vector<std::string>& argv, int timeoutMs = 1500) {
  CommandOutput result;
  if (argv.empty()) return result;

  // Build argv pointers strictly BEFORE fork() so the child performs zero heap
  // allocations between fork() and execvp() (async-signal-safe in multi-threaded host).
  std::vector<char*> cargs;
  cargs.reserve(argv.size() + 1);
  for (const auto& arg : argv) cargs.push_back(const_cast<char*>(arg.c_str()));
  cargs.push_back(nullptr);

  int pipefd[2] = {-1, -1};
  if (pipe2(pipefd, O_CLOEXEC) != 0) return result;

  const pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return result;
  }
  if (pid == 0) {
    close(pipefd[0]);
    dup2(pipefd[1], STDOUT_FILENO);
    close(pipefd[1]);
    const int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
      dup2(devnull, STDIN_FILENO);
      dup2(devnull, STDERR_FILENO);
      if (devnull > STDERR_FILENO) close(devnull);
    }
    execvp(cargs[0], cargs.data());
    _exit(127);
  }

  close(pipefd[1]);
  const int flags = fcntl(pipefd[0], F_GETFL);
  if (flags >= 0) fcntl(pipefd[0], F_SETFL, flags | O_NONBLOCK);

  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  bool timedOut = false;
  bool overflow = false;
  char buf[8192];

  while (true) {
    const auto now = std::chrono::steady_clock::now();
    if (now >= deadline) {
      timedOut = true;
      break;
    }
    const int remaining = static_cast<int>(
        std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count());
    struct pollfd pfd {};
    pfd.fd = pipefd[0];
    pfd.events = POLLIN;
    const int pr = poll(&pfd, 1, std::max(1, remaining));
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (pr == 0) {
      timedOut = true;
      break;
    }
    if (pfd.revents & (POLLIN | POLLHUP | POLLERR)) {
      const ssize_t n = read(pipefd[0], buf, sizeof(buf));
      if (n > 0) {
        if (result.stdoutText.size() + static_cast<size_t>(n) > kMaxCommandBytes) {
          overflow = true;
          break;
        }
        result.stdoutText.append(buf, static_cast<size_t>(n));
      } else if (n == 0) {
        break;
      } else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
        break;
      }
    }
  }
  close(pipefd[0]);

  if (timedOut || overflow) {
    kill(pid, SIGKILL);
  }
  int status = 0;
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
  }
  if (!timedOut && !overflow && WIFEXITED(status)) {
    result.exitCode = WEXITSTATUS(status);
    result.ok = (result.exitCode == 0);
  }
  return result;
}

std::string iso8601UtcNow() {
  const std::time_t now = std::time(nullptr);
  struct tm utc {};
  gmtime_r(&now, &utc);
  char buf[32];
  std::strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &utc);
  return std::string(buf);
}

std::string extractMetadataNameField(const Json& val) {
  if (val.is_object()) {
    auto it = val.find("name");
    if (it != val.end() && it->is_string()) return it->get<std::string>();
  } else if (val.is_string()) {
    const auto s = val.get<std::string>();
    if (!s.empty() && s.front() == '{') {
      try {
        const auto inner = Json::parse(s);
        if (inner.is_object() && inner.contains("name") && inner["name"].is_string()) {
          return inner["name"].get<std::string>();
        }
      } catch (...) {
      }
    }
    return s;
  }
  return {};
}

bool ensurePrivateDirectory(const std::string& dir) {
  struct stat st {};
  if (lstat(dir.c_str(), &st) == 0) {
    if (!S_ISDIR(st.st_mode) || st.st_uid != getuid()) return false;
    return true;
  }
  const auto slash = dir.find_last_of('/');
  if (slash != std::string::npos && slash > 0) {
    if (!ensurePrivateDirectory(dir.substr(0, slash))) return false;
  }
  if (mkdir(dir.c_str(), 0700) != 0 && errno != EEXIST) return false;
  if (lstat(dir.c_str(), &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != getuid()) return false;
  return true;
}

bool isSafePipeWireNodeName(const std::string& name) {
  if (name.empty() || name.size() > 256) return false;
  for (unsigned char c : name) {
    if (c < 0x20 || c == '"' || c == '\\' || c == '\'' || c == '\n' || c == '\r') return false;
  }
  return true;
}

}  // namespace

PipeWireGraphSnapshot parsePipeWireDumpJson(const std::string& jsonText, pid_t selfPid) {
  PipeWireGraphSnapshot snap;
  Json root;
  try {
    root = Json::parse(jsonText);
  } catch (...) {
    return snap;
  }
  if (!root.is_array()) return snap;
  snap.reachable = true;

  struct RawNode {
    uint32_t id = 0;
    std::string name;
    std::string description;
    std::string mediaClass;
    std::string deviceClass;
    std::string state;
    pid_t appPid = -1;
  };
  std::unordered_map<uint32_t, RawNode> nodes;
  std::unordered_map<std::string, uint32_t> sourceNameToId;

  struct RawLink {
    uint32_t outNode = 0;
    uint32_t inNode = 0;
    std::string state;
  };
  std::vector<RawLink> links;

  for (const auto& obj : root) {
    if (!obj.is_object()) continue;
    const std::string type = obj.value("type", "");
    if (type == "PipeWire:Interface:Metadata") {
      const auto propsIt = obj.find("props");
      if (propsIt == obj.end() || !propsIt->is_object()) continue;
      if (propsIt->value("metadata.name", "") != "default") continue;
      const auto metaIt = obj.find("metadata");
      if (metaIt == obj.end() || !metaIt->is_array()) continue;
      for (const auto& entry : *metaIt) {
        if (!entry.is_object()) continue;
        const std::string key = entry.value("key", "");
        if (!entry.contains("value")) continue;
        if (key == "default.audio.source") {
          snap.defaultSourceName = extractMetadataNameField(entry["value"]);
        } else if (key == "default.configured.audio.source") {
          snap.configuredDefaultSourceName = extractMetadataNameField(entry["value"]);
        }
      }
    } else if (type == "PipeWire:Interface:Node") {
      if (!obj.contains("id") || !obj["id"].is_number_unsigned()) continue;
      const auto infoIt = obj.find("info");
      if (infoIt == obj.end() || !infoIt->is_object()) continue;
      const auto propsIt = infoIt->find("props");
      if (propsIt == infoIt->end() || !propsIt->is_object()) continue;

      RawNode node;
      node.id = obj["id"].get<uint32_t>();
      node.state = infoIt->value("state", "");
      node.name = propsIt->value("node.name", "");
      node.description = propsIt->value("node.description", "");
      if (node.description.empty()) node.description = propsIt->value("node.nick", node.name);
      node.mediaClass = propsIt->value("media.class", "");
      node.deviceClass = propsIt->value("device.class", "");
      if (propsIt->contains("application.process.id")) {
        const auto& pidVal = (*propsIt)["application.process.id"];
        if (pidVal.is_number_integer()) {
          node.appPid = static_cast<pid_t>(pidVal.get<int64_t>());
        } else if (pidVal.is_string()) {
          const auto s = pidVal.get<std::string>();
          char* end = nullptr;
          const long parsed = std::strtol(s.c_str(), &end, 10);
          if (end && *end == '\0' && parsed > 0) node.appPid = static_cast<pid_t>(parsed);
        }
      }

      const bool isAudioSource = node.mediaClass.rfind("Audio/Source", 0) == 0;
      if (isAudioSource && node.deviceClass != "monitor") {
        snap.sources.push_back({node.id, node.name, node.description, node.mediaClass, node.state});
        sourceNameToId[node.name] = node.id;
        if (node.name == nexting::remote_mic::kPublicNodeName) {
          snap.nextingNodeId = node.id;
        }
      }
      nodes[node.id] = std::move(node);
    } else if (type == "PipeWire:Interface:Link") {
      const auto infoIt = obj.find("info");
      if (infoIt == obj.end() || !infoIt->is_object()) continue;
      if (!infoIt->contains("output-node-id") || !infoIt->contains("input-node-id")) continue;
      if (!(*infoIt)["output-node-id"].is_number_unsigned() ||
          !(*infoIt)["input-node-id"].is_number_unsigned()) {
        continue;
      }
      links.push_back({
          (*infoIt)["output-node-id"].get<uint32_t>(),
          (*infoIt)["input-node-id"].get<uint32_t>(),
          infoIt->value("state", ""),
      });
    }
  }

  std::optional<uint32_t> defaultSourceId;
  if (!snap.defaultSourceName.empty()) {
    if (const auto it = sourceNameToId.find(snap.defaultSourceName); it != sourceNameToId.end()) {
      defaultSourceId = it->second;
      snap.defaultSourceDescription = nodes[it->second].description;
    } else {
      for (const auto& [id, node] : nodes) {
        (void)id;
        if (node.name == snap.defaultSourceName) {
          snap.defaultSourceDescription = node.description;
          break;
        }
      }
    }
  }

  for (const auto& link : links) {
    if (link.state != "active") continue;
    if (snap.nextingNodeId.has_value() && link.outNode == *snap.nextingNodeId) {
      snap.consumersActive = true;
    }
    if (defaultSourceId.has_value() && link.outNode == *defaultSourceId &&
        snap.defaultSourceName != nexting::remote_mic::kPublicNodeName &&
        snap.defaultSourceName != "auto_null") {
      const auto targetIt = nodes.find(link.inNode);
      if (targetIt != nodes.end() &&
          targetIt->second.mediaClass == "Stream/Input/Audio" &&
          (selfPid <= 0 || targetIt->second.appPid != selfPid)) {
        snap.defaultInputBusy = true;
      }
    }
  }

  return snap;
}

std::optional<uint64_t> readLinuxProcessStartTicks(pid_t pid) {
  if (pid <= 0) return std::nullopt;
  const std::string path = "/proc/" + std::to_string(pid) + "/stat";
  const int fd = open(path.c_str(), O_RDONLY | O_CLOEXEC);
  if (fd < 0) return std::nullopt;
  char buf[4096];
  const ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n <= 0) return std::nullopt;
  buf[n] = '\0';
  const std::string_view text(buf, static_cast<size_t>(n));
  const size_t rparen = text.rfind(')');
  if (rparen == std::string_view::npos || rparen + 2 >= text.size()) return std::nullopt;
  // Field 3 starts after ") "; field 22 (starttime) is index 19 (0-based from field 3).
  std::istringstream iss(std::string(text.substr(rparen + 2)));
  std::string token;
  for (int i = 0; i <= 19; ++i) {
    if (!(iss >> token)) return std::nullopt;
  }
  char* end = nullptr;
  const unsigned long long ticks = std::strtoull(token.c_str(), &end, 10);
  if (!end || *end != '\0' || ticks == 0) return std::nullopt;
  return static_cast<uint64_t>(ticks);
}

bool isLinuxProcessAlive(pid_t pid, uint64_t expectedStartTicks) {
  if (pid <= 0) return false;
  if (kill(pid, 0) != 0 && errno == ESRCH) return false;
  if (expectedStartTicks > 0) {
    const auto actual = readLinuxProcessStartTicks(pid);
    if (!actual.has_value() || *actual != expectedStartTicks) return false;
  }
  return true;
}

std::string defaultInputBackupPath() {
  if (const char* nextingHome = std::getenv("NEXTING_HOME"); nextingHome && *nextingHome) {
    return std::string(nextingHome) + "/remote-host/default-input-backup.json";
  }
  const char* home = std::getenv("HOME");
  std::string base = (home && *home) ? std::string(home) : "/tmp";
  return base + "/.nexting/remote-host/default-input-backup.json";
}

std::optional<nexting::remote_mic::DefaultInputBackup> readDefaultInputBackup(
    const std::string& path) {
  const int fd = open(path.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return std::nullopt;
  struct stat st {};
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 || st.st_size > 65536) {
    close(fd);
    return std::nullopt;
  }
  std::string content(static_cast<size_t>(st.st_size), '\0');
  size_t total = 0;
  while (total < content.size()) {
    const ssize_t n = read(fd, content.data() + total, content.size() - total);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    total += static_cast<size_t>(n);
  }
  close(fd);
  content.resize(total);

  try {
    const auto j = Json::parse(content);
    if (!j.is_object()) return std::nullopt;
    nexting::remote_mic::DefaultInputBackup b;
    b.version = j.value("version", 0);
    b.previousDefaultInputUID = j.value("previousDefaultInputUID", "");
    if (j.contains("previousDefaultInputName") && j["previousDefaultInputName"].is_string()) {
      b.previousDefaultInputName = j["previousDefaultInputName"].get<std::string>();
    }
    b.switchedAt = j.value("switchedAt", "");
    b.sessionId = j.value("sessionId", "");
    b.hostPid = j.value("hostPid", 0);
    b.hostStartTicks = j.value("hostStartTicks", static_cast<uint64_t>(0));
    if (!b.isValid()) return std::nullopt;
    return b;
  } catch (...) {
    return std::nullopt;
  }
}

bool writeDefaultInputBackup(const nexting::remote_mic::DefaultInputBackup& backup,
                             const std::string& path) {
  if (!backup.isValid()) return false;
  const auto slash = path.find_last_of('/');
  if (slash == std::string::npos || slash == 0) return false;
  const std::string dir = path.substr(0, slash);
  if (!ensurePrivateDirectory(dir)) return false;

  Json j = {
      {"version", backup.version},
      {"previousDefaultInputUID", backup.previousDefaultInputUID},
      {"previousDefaultInputName",
       backup.previousDefaultInputName.has_value()
           ? Json(*backup.previousDefaultInputName)
           : Json(nullptr)},
      {"switchedAt", backup.switchedAt},
      {"sessionId", backup.sessionId},
      {"hostPid", backup.hostPid},
      {"hostStartTicks", backup.hostStartTicks},
  };
  const std::string body = j.dump(2) + "\n";

  const std::string tmpPath =
      path + ".tmp." + std::to_string(static_cast<long>(getpid()));
  unlink(tmpPath.c_str());
  const int fd = open(tmpPath.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return false;

  size_t written = 0;
  bool ok = true;
  while (written < body.size()) {
    const ssize_t n = write(fd, body.data() + written, body.size() - written);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) {
      ok = false;
      break;
    }
    written += static_cast<size_t>(n);
  }
  if (ok) ok = (fsync(fd) == 0);
  close(fd);
  if (!ok) {
    unlink(tmpPath.c_str());
    return false;
  }
  if (rename(tmpPath.c_str(), path.c_str()) != 0) {
    unlink(tmpPath.c_str());
    return false;
  }
  return true;
}

void removeDefaultInputBackup(const std::string& path) {
  unlink(path.c_str());
}

PipeWireGraphSnapshot PipeWireControl::querySnapshot() const {
  const auto out = runBoundedCommand({"pw-dump"}, 1500);
  if (!out.ok || out.stdoutText.empty()) return {};
  return parsePipeWireDumpJson(out.stdoutText, getpid());
}

bool PipeWireControl::setDefaultSourceById(uint32_t nodeId, const std::string& nodeName) const {
  if (nodeId > 0) {
    const auto res = runBoundedCommand({"wpctl", "set-default", std::to_string(nodeId)}, 1500);
    if (res.ok) return true;
  }
  if (!isSafePipeWireNodeName(nodeName)) return false;
  const std::string jsonVal = Json({{"name", nodeName}}).dump();
  const auto res =
      runBoundedCommand({"pw-metadata", "0", "default.configured.audio.source", jsonVal}, 1500);
  return res.ok;
}

bool PipeWireControl::clearConfiguredDefaultSource() const {
  const auto res =
      runBoundedCommand({"pw-metadata", "-d", "0", "default.configured.audio.source"}, 1500);
  return res.ok;
}

bool PipeWireControl::restoreDefaultSource(const std::string& previousNodeName,
                                           const PipeWireGraphSnapshot& snapshot) const {
  if (previousNodeName.empty() || previousNodeName == "auto_null") {
    return clearConfiguredDefaultSource();
  }
  for (const auto& src : snapshot.sources) {
    if (src.name == previousNodeName) {
      return setDefaultSourceById(src.id, src.name);
    }
  }
  return clearConfiguredDefaultSource();
}

LinuxDefaultInputManager::LinuxDefaultInputManager(std::string sessionId,
                                                   bool autoSwitchEnabled,
                                                   std::string backupPath)
    : sessionId_(std::move(sessionId)),
      backupPath_(std::move(backupPath)),
      autoSwitchEnabled_(autoSwitchEnabled) {}

LinuxDefaultInputManager::~LinuxDefaultInputManager() {
  restoreIfOwned(/*includeManualPin=*/true);
}

void LinuxDefaultInputManager::recoverStaleBackupOnStartup(const std::string& backupPath) {
  const auto backup = readDefaultInputBackup(backupPath);
  if (!backup.has_value()) return;
  if (isLinuxProcessAlive(backup->hostPid, backup->hostStartTicks)) return;

  PipeWireControl control;
  const auto snap = control.querySnapshot();
  if (!snap.reachable) return;

  const bool prevPresent = std::any_of(
      snap.sources.begin(), snap.sources.end(),
      [&](const PipeWireSourceInfo& s) { return s.name == backup->previousDefaultInputUID; });
  const auto decision = nexting::remote_mic::RemoteMicDefaultInputPolicy::EvaluateRestore(
      *backup, snap.defaultSourceName, snap.configuredDefaultSourceName, prevPresent);

  if (decision.kind == nexting::remote_mic::RemoteMicDefaultInputPolicy::RestoreDecision::Kind::Restore) {
    (void)control.restoreDefaultSource(decision.previousUID, snap);
  } else if (decision.kind ==
             nexting::remote_mic::RemoteMicDefaultInputPolicy::RestoreDecision::Kind::ClearConfiguredDefault) {
    (void)control.clearConfiguredDefaultSource();
  }
  removeDefaultInputBackup(backupPath);
}

PipeWireGraphSnapshot LinuxDefaultInputManager::refresh(
    nexting::remote_mic::DriverState driverState,
    nexting::remote_mic::DefaultInputHints& hintsOut) {
  constexpr auto kSwitchGrace = std::chrono::milliseconds(2000);
  const auto snap = control_.querySnapshot();
  const bool pointsToNexting =
      snap.defaultSourceName == nexting::remote_mic::kPublicNodeName ||
      snap.configuredDefaultSourceName == nexting::remote_mic::kPublicNodeName;
  if (pointsToNexting) {
    // WirePlumber reflected nexting-mic; settle grace is no longer needed so any
    // subsequent manual switch to a 3rd mic is detected immediately.
    hasSwitchedAt_ = false;
  }
  const bool withinGrace =
      hasSwitchedAt_ && (std::chrono::steady_clock::now() - lastSwitchedAt_) < kSwitchGrace;
  if (ownership_.temporarySwitchActive() && snap.reachable && !pointsToNexting && !withinGrace) {
    // User manually switched to a 3rd microphone after WirePlumber settled; drop ownership cleanly.
    ownership_.clearOwnership();
    hasSwitchedAt_ = false;
    ownedBackup_.reset();
    removeDefaultInputBackup(backupPath_);
  }
  const std::string& effectiveDefaultSource =
      (ownership_.temporarySwitchActive() && withinGrace && !pointsToNexting)
          ? nexting::remote_mic::kPublicNodeName
          : snap.defaultSourceName;
  hintsOut = nexting::remote_mic::RemoteMicDefaultInputPolicy::MakeHints(
      driverState,
      effectiveDefaultSource,
      ownership_.temporarySwitchActive(),
      snap.defaultInputBusy,
      snap.consumersActive);
  return snap;
}

bool LinuxDefaultInputManager::performSwitchToNexting(
    const PipeWireGraphSnapshot& snapshot,
    const std::string& previousUID,
    const std::optional<std::string>& previousName) {
  if (!snapshot.nextingNodeId.has_value()) return false;

  nexting::remote_mic::DefaultInputBackup backup;
  backup.version = nexting::remote_mic::DefaultInputBackup::kCurrentVersion;
  backup.previousDefaultInputUID = previousUID;
  backup.previousDefaultInputName = previousName;
  backup.switchedAt = iso8601UtcNow();
  backup.sessionId = sessionId_;
  backup.hostPid = getpid();
  backup.hostStartTicks = readLinuxProcessStartTicks(backup.hostPid).value_or(0);

  // Strict invariant: persist backup BEFORE mutating PipeWire default source.
  if (!writeDefaultInputBackup(backup, backupPath_)) return false;

  if (!control_.setDefaultSourceById(*snapshot.nextingNodeId, nexting::remote_mic::kPublicNodeName)) {
    removeDefaultInputBackup(backupPath_);
    return false;
  }

  ownedBackup_ = std::move(backup);

  // Give WirePlumber up to ~150 ms to reflect the new default.audio.source so immediate
  // mic.status readback sees defaultInputIsNextingMic=true without lag.
  bool settled = false;
  for (int attempt = 0; attempt < 6; ++attempt) {
    const auto check = control_.querySnapshot();
    if (check.defaultSourceName == nexting::remote_mic::kPublicNodeName) {
      settled = true;
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(25));
  }
  if (!settled) {
    lastSwitchedAt_ = std::chrono::steady_clock::now();
    hasSwitchedAt_ = true;
  } else {
    hasSwitchedAt_ = false;
  }
  return true;
}

bool LinuxDefaultInputManager::tryAutoSwitch(nexting::remote_mic::DriverState driverState,
                                             const PipeWireGraphSnapshot& snapshot) {
  if (!snapshot.reachable || !snapshot.nextingNodeId.has_value()) return false;

  nexting::remote_mic::RemoteMicDefaultInputPolicy::AutoSwitchInput input;
  input.driverState = driverState;
  input.defaultInputUID = snapshot.defaultSourceName;
  input.defaultInputName = snapshot.defaultSourceDescription.empty()
                               ? std::nullopt
                               : std::optional<std::string>(snapshot.defaultSourceDescription);
  input.previousDefaultRunningSomewhere = snapshot.defaultInputBusy;
  input.consumersActive = snapshot.consumersActive;
  input.autoSwitchEnabled = autoSwitchEnabled_;
  input.alreadyTemporarilySwitched = ownership_.temporarySwitchActive();

  const auto decision =
      nexting::remote_mic::RemoteMicDefaultInputPolicy::EvaluateAutoSwitch(input);
  if (!decision.shouldSwitch) return false;
  if (!performSwitchToNexting(snapshot, decision.previousUID, decision.previousName)) {
    // Fail soft on transient switch error; never latch so next take can retry cleanly.
    return false;
  }
  ownership_.onAutoSwitchSucceeded();
  return true;
}

bool LinuxDefaultInputManager::manualSwitch(nexting::remote_mic::DriverState driverState) {
  if (driverState != nexting::remote_mic::DriverState::Ready) return false;

  // If already temporarily switched by auto-switch (e.g. mid-take or mid-180ms grace),
  // promote existing ownership to an explicit manual pin while keeping the original backup.
  if (ownership_.ownedByAutoSwitch && ownedBackup_.has_value()) {
    const auto snap = control_.querySnapshot();
    const bool stillNexting =
        snap.reachable &&
        (snap.defaultSourceName == nexting::remote_mic::kPublicNodeName ||
         snap.configuredDefaultSourceName == nexting::remote_mic::kPublicNodeName);
    if (stillNexting) {
      ownership_.onManualPinSucceeded();
      return true;
    }
    // User switched to a 3rd mic externally; drop stale backup and re-evaluate against 3rd mic.
    ownership_.clearOwnership();
    hasSwitchedAt_ = false;
    ownedBackup_.reset();
    removeDefaultInputBackup(backupPath_);
  }
  if (ownership_.manualOverridePinned) return false;

  const auto snap = control_.querySnapshot();
  if (!snap.reachable || !snap.nextingNodeId.has_value()) return false;

  const auto desc = snap.defaultSourceDescription.empty()
                        ? std::nullopt
                        : std::optional<std::string>(snap.defaultSourceDescription);
  const auto decision = nexting::remote_mic::RemoteMicDefaultInputPolicy::EvaluateManualSwitch(
      driverState, snap.defaultSourceName, desc);
  if (!decision.shouldSwitch) return false;
  if (!performSwitchToNexting(snap, decision.previousUID, decision.previousName)) {
    return false;
  }
  ownership_.onManualPinSucceeded();
  return true;
}

bool LinuxDefaultInputManager::restoreIfOwned(bool includeManualPin) {
  if (!ownership_.onImmediateRestore(includeManualPin)) {
    if (!ownedBackup_.has_value()) ownership_.clearOwnership();
    return false;
  }
  if (!ownedBackup_.has_value()) {
    ownership_.clearOwnership();
    return false;
  }

  const auto backup = *ownedBackup_;
  ownedBackup_.reset();
  ownership_.clearOwnership();
  hasSwitchedAt_ = false;

  const auto snap = control_.querySnapshot();
  bool restored = false;
  if (snap.reachable) {
    const bool prevPresent = std::any_of(
        snap.sources.begin(), snap.sources.end(),
        [&](const PipeWireSourceInfo& s) { return s.name == backup.previousDefaultInputUID; });
    const auto decision = nexting::remote_mic::RemoteMicDefaultInputPolicy::EvaluateRestore(
        backup, snap.defaultSourceName, snap.configuredDefaultSourceName, prevPresent);
    if (decision.kind ==
        nexting::remote_mic::RemoteMicDefaultInputPolicy::RestoreDecision::Kind::Restore) {
      restored = control_.restoreDefaultSource(decision.previousUID, snap);
    } else if (decision.kind ==
               nexting::remote_mic::RemoteMicDefaultInputPolicy::RestoreDecision::Kind::ClearConfiguredDefault) {
      restored = control_.clearConfiguredDefaultSource();
    }
    if (restored) {
      // Give WirePlumber up to ~150 ms to reflect the restored default source so immediate
      // mic.status / peer.micState readback reports defaultInputIsNextingMic=false cleanly.
      for (int attempt = 0; attempt < 6; ++attempt) {
        const auto check = control_.querySnapshot();
        if (check.defaultSourceName != nexting::remote_mic::kPublicNodeName &&
            check.configuredDefaultSourceName != nexting::remote_mic::kPublicNodeName) {
          break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(25));
      }
    }
  }
  removeDefaultInputBackup(backupPath_);
  return restored;
}

}  // namespace nexting::linux_remote
