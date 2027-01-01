import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('production Secret is move-assignable for future and wipes replaced bytes', () => {
  // Compile the actual value type independently of the Windows UI/OS APIs.
  // Only SecureZeroMemory is a test seam; the native release build checks MSVC.
  const source = readFileSync(new URL('../src/terminal_security.hpp', import.meta.url), 'utf8');
  const start = source.indexOf('struct Secret {');
  const end = source.indexOf('\n};', start);
  assert.ok(start >= 0 && end > start);
  const dir = mkdtempSync(join(tmpdir(), 'nexting-terminal-secret-'));
  try {
    const cpp = join(dir, 'check.cpp');
    const windows = process.platform === 'win32';
    const binary = join(dir, windows ? 'check.exe' : 'check');
    writeFileSync(cpp, `
#include <cassert>
#include <chrono>
#include <future>
#include <string>
#include <type_traits>
#include <utility>
static size_t wipes = 0;
static std::string wiped;
static void SecureZeroMemory(void* pointer, size_t count) {
  wiped.assign(static_cast<char*>(pointer), count); ++wipes;
  volatile char* bytes = static_cast<volatile char*>(pointer);
  while (count--) *bytes++ = 0;
}
${source.slice(start, end + 3)}
static_assert(!std::is_copy_constructible_v<Secret>);
static_assert(!std::is_copy_assignable_v<Secret>);
static_assert(std::is_nothrow_move_assignable_v<Secret>);
int main() {
  for (size_t size : {size_t(3), size_t(256)}) {
    Secret destination; destination.bytes.assign(size, 'x');
    Secret incoming; incoming.bytes = "replacement";
    const auto before = wipes;
    destination = std::move(incoming);
    assert(wipes == before + 1 && wiped == std::string(size, 'x'));
    assert(destination.bytes == "replacement");
    Secret* alias = &destination;
    destination = std::move(*alias);
    assert(wipes == before + 1 && destination.bytes == "replacement");
    const auto destroyed = wipes;
    { Secret ephemeral; ephemeral.bytes.assign(size, 'z'); }
    assert(wipes == destroyed + 1 && wiped == std::string(size, 'z'));
  }
  std::promise<Secret> promise;
  auto future = promise.get_future();
  Secret input; input.bytes = "fixture";
  promise.set_value(std::move(input));
  assert(future.wait_for(std::chrono::milliseconds(0)) == std::future_status::ready);
  Secret output; output.bytes = "previous";
  output = future.get();
  assert(output.bytes == "fixture" && wiped == "previous");
}
`);
    const compiler = process.env.CXX || (windows ? 'cl.exe' : 'c++');
    const flags = windows
      ? ['/nologo', '/std:c++17', '/EHsc', cpp, `/Fo${join(dir, 'check.obj')}`, `/Fe${binary}`]
      : ['-std=c++17', '-pthread', cpp, '-o', binary];
    const build = spawnSync(compiler, flags, { encoding: 'utf8' });
    assert.equal(build.status, 0, build.stderr || String(build.error));
    const run = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr || String(run.error));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
