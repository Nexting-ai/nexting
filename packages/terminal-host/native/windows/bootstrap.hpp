#pragma once

#include "json.hpp"
#include <cstdint>
#include <stdexcept>
#include <string>
#include <utility>

namespace terminal_win {
template <typename ReadByte>
std::string ReadBootstrapRecord(ReadByte read_byte) {
  std::string record;
  for (;;) {
    const char byte = read_byte();
    if (byte == '\n')
      return record;
    if (record.size() >= 8192)
      throw std::runtime_error("native_operation_failed");
    record += byte;
  }
}

struct BootstrapConfig {
  nlohmann::json metadata;
  std::string path;
  std::string nonce;
  std::uint32_t parent_pid;

  // The helper reads mode and dimensions at different stages. The broker
  // leaves terminal dimensions unset.
  bool is_broker() const {
    return metadata.value("mode", std::string()) == "ipc";
  }
  short cols() const { return metadata.at("cols").get<short>(); }
  short rows() const { return metadata.at("rows").get<short>(); }
};

inline BootstrapConfig ParseBootstrap(const std::string &record) {
  auto metadata = nlohmann::json::parse(record);
  if (!metadata.is_object())
    throw std::runtime_error("native_operation_failed");
  auto path = metadata.at("path").get<std::string>();
  auto nonce = metadata.at("nonce").get<std::string>();
  if (nonce.size() != 64 ||
      nonce.find_first_not_of("0123456789abcdef") != std::string::npos)
    throw std::runtime_error("native_operation_failed");
  const auto parent_pid = metadata.at("parentPid").get<std::uint32_t>();
  return {std::move(metadata), std::move(path), std::move(nonce), parent_pid};
}
} // namespace terminal_win
