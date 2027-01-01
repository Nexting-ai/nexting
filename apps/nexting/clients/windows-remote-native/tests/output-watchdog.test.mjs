import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('output watchdog reads the write marker once and preserves the stall boundaries', () => {
  // Compile the exact predicate without the Win32 pipe and WebRTC dependencies.
  const source = readFileSync(new URL('../src/server.hpp', import.meta.url), 'utf8');
  const predicate = source.match(/  bool WriteStalled\(int64_t timeoutMs\) const \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(predicate);
  const directory = mkdtempSync(join(tmpdir(), 'nexting-output-watchdog-'));
  try {
    const windows = process.platform === 'win32';
    const cpp = join(directory, 'check.cpp');
    const program = join(directory, windows ? 'check.exe' : 'check');
    writeFileSync(cpp, `
#include <cassert>
#include <cstdint>
#include <initializer_list>

constexpr int64_t NowMs() { return 10'000; }

struct WriteMarker {
  int64_t initial;
  mutable unsigned reads = 0;
  // Model the writer clearing the marker immediately after the first read.
  int64_t load() const { return reads++ == 0 ? initial : 0; }
  operator int64_t() const { return load(); }
};

struct TestOutput {
  WriteMarker writeStarted_;
${predicate}
};

void Check(int64_t started, int64_t timeout, bool stalled) {
  const TestOutput output{{started}};
  assert(output.WriteStalled(timeout) == stalled);
  assert(output.writeStarted_.reads == 1);
}

int main() {
  for (const int64_t timeout : {1'000, 2'000, 5'000}) {
    Check(0, timeout, false);
    Check(NowMs() - timeout + 1, timeout, false);
    Check(NowMs() - timeout, timeout, false);
    Check(NowMs() - timeout - 1, timeout, true);
    Check(NowMs() + 1, timeout, false);
  }
}
`);
    const compiler = process.env.CXX || (windows ? 'cl.exe' : 'c++');
    const argumentsForCompiler = windows
      ? ['/nologo', '/std:c++17', '/EHsc', '/W4', '/WX', cpp, `/Fe:${program}`]
      : ['-std=c++17', '-Wall', '-Wextra', '-Werror', cpp, '-o', program];
    const compiled = spawnSync(compiler, argumentsForCompiler, { cwd: directory, encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.error?.message ?? compiled.stderr ?? compiled.stdout);
    const checked = spawnSync(program, [], { cwd: directory, encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.error?.message ?? checked.stderr ?? checked.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
