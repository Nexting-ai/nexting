#include "bootstrap.hpp"

#include <cstdio>
#include <string_view>

namespace {
using Json = nlohmann::json;
using terminal_win::ParseBootstrap;
using terminal_win::ReadBootstrapRecord;

void Check(bool accepted, const std::string &message) {
  if (!accepted)
    throw std::runtime_error(message);
}

template <typename Exception, typename Test>
void Reject(Test test, const std::string &message) {
  try {
    test();
  } catch (const Exception &) {
    return;
  }
  throw std::runtime_error("Accepted " + message);
}

std::string Read(std::string_view input) {
  std::size_t pos = 0;
  return ReadBootstrapRecord([&] { return input.at(pos++); });
}

void TestBootstrap() {
  const std::string path = R"(\\.\pipe\nexting-terminal-ci)";
  const std::string nonce =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const Json record = {{"path", path},
                       {"nonce", nonce},
                       {"parentPid", 4242},
                       {"cols", 80},
                       {"rows", 24}};
  const auto line = record.dump();
  const auto terminal = ParseBootstrap(Read(line + "\ntrailer"));
  Check(terminal.path == path && terminal.nonce == nonce &&
            terminal.parent_pid == 4242 && !terminal.is_broker() &&
            terminal.cols() == 80 && terminal.rows() == 24,
        "Terminal metadata differs from the input");
  const auto broker = ParseBootstrap(Json{
      {"path", path},
      {"nonce", nonce},
      {"parentPid", 4242},
      {"mode", "ipc"}}.dump());
  Check(broker.is_broker() && broker.path == path && broker.nonce == nonce &&
            broker.parent_pid == 4242,
        "Broker metadata differs from the input");

  const auto padded = std::string(8192 - line.size(), ' ') + line;
  Check(Read(padded + "\n") == padded, "The 8192-byte boundary was rejected");
  Reject<std::runtime_error>([&] { Read(" " + padded + "\n"); },
                             "an oversized record");
  Reject<std::out_of_range>([&] { Read(line); }, "EOF before the newline");
  Reject<Json::parse_error>([] { ParseBootstrap(R"({"path":)"); },
                            "malformed JSON");
  Reject<std::runtime_error>([] { ParseBootstrap("[]"); }, "an array");

  for (const auto *field : {"path", "nonce", "parentPid"}) {
    auto bad = record;
    bad.erase(field);
    Reject<Json::out_of_range>([&] { ParseBootstrap(bad.dump()); },
                               std::string("missing ") + field);
    bad[field] = nullptr;
    Reject<Json::type_error>([&] { ParseBootstrap(bad.dump()); },
                             std::string("a null ") + field);
  }
  for (const auto &bad_nonce : {nonce.substr(1), nonce + '0',
                                nonce.substr(1) + 'g', nonce.substr(1) + 'A'}) {
    auto bad = record;
    bad["nonce"] = bad_nonce;
    Reject<std::runtime_error>([&] { ParseBootstrap(bad.dump()); },
                               "an invalid nonce");
  }

  auto malformed = record;
  malformed["mode"] = false;
  malformed["cols"] = "80";
  malformed.erase("rows");
  const auto metadata = ParseBootstrap(malformed.dump());
  Reject<Json::type_error>([&] { metadata.is_broker(); }, "a boolean mode");
  Reject<Json::type_error>([&] { metadata.cols(); }, "string columns");
  Reject<Json::out_of_range>([&] { metadata.rows(); }, "missing rows");
}
} // namespace

int main() {
  try {
    TestBootstrap();
    std::puts("ConPTY bootstrap parsing and framing passed");
    return 0;
  } catch (const std::exception &error) {
    std::fprintf(stderr, "ConPTY bootstrap test failed: %s\n", error.what());
    return 1;
  }
}
