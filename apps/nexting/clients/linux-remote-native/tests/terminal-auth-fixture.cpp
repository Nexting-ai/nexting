#include "../src/terminal_auth.hpp"

#include <glib.h>

#include <iostream>
#include <string_view>

using nexting::linux_remote::TerminalAuth;

struct Receipt {
  TerminalAuth auth{true};
  GMainLoop* loop = g_main_loop_new(nullptr, false);
  std::string_view expected;
  int status = 1;

  explicit Receipt(std::string_view outcome) : expected(outcome) {}
  ~Receipt() { g_main_loop_unref(loop); }
};

int main(int argc, char** argv) {
  if (argc != 2) return 64;
  Receipt receipt(argv[1]);
  auto begin = g_timeout_add(15, [](gpointer data) -> gboolean {
    auto& receipt = *static_cast<Receipt*>(data);
    if (!receipt.auth.observation()) return G_SOURCE_CONTINUE;
    if (!receipt.auth.verify("NEXTING-FIXTURE-ONLY", [&receipt](std::string_view outcome) {
      receipt.status = outcome == receipt.expected ? 0 : 1;
      std::cout << outcome << '\n';
      g_main_loop_quit(receipt.loop);
    })) g_main_loop_quit(receipt.loop);
    return G_SOURCE_REMOVE;
  }, &receipt);
  auto timeout = g_timeout_add_seconds(5, [](gpointer data) -> gboolean {
    g_main_loop_quit(static_cast<Receipt*>(data)->loop);
    return G_SOURCE_REMOVE;
  }, &receipt);
  g_main_loop_run(receipt.loop);
  for (auto source : {begin, timeout}) {
    if (auto* live = g_main_context_find_source_by_id(nullptr, source)) g_source_destroy(live);
  }
  return receipt.status;
}
