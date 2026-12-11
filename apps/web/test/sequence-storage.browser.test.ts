import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

declare global { interface Window { sequenceStorage: typeof import('../src/storage.js'); } }

test('actual IndexedDB floor advancement is atomic across tabs, scoped, monotonic and stale-safe', { timeout: 30_000 }, async t => {
  const script = await build({ entryPoints: [fileURLToPath(new URL('../src/storage.ts', import.meta.url))], bundle: true,
    format: 'iife', globalName: 'sequenceStorage', platform: 'browser', write: false,
    plugins: [{ name: 'unused-node-imports', setup(build) {
      build.onResolve({ filter: /^node:/ }, args => ({ path: args.path, external: true, sideEffects: false }));
    } }],
  });
  const server = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>Isolated sequence fixture</title>'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const executable = configured ?? (existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.ok(existsSync(executable));
  const browser = await chromium.launch({ headless: true, executablePath: executable }); t.after(() => browser.close());
  const context = await browser.newContext();
  const pages = await Promise.all([context.newPage(), context.newPage()]);
  for (const page of pages) { await page.goto(`http://127.0.0.1:${address.port}`); await page.addScriptTag({ content: script.outputFiles[0]!.text }); }
  const [first, second] = pages;
  await first!.evaluate(async () => {
    const s = window.sequenceStorage;
    await s.write('sequence:own', 8); await s.write('sequence:other', 90);
  });
  const allocations = await Promise.all(pages.map((page, index) => page.evaluate(async index => {
    const s = window.sequenceStorage;
    const allocated: number[] = [];
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      if (i % 3 === 0) await s.advanceSequenceFloor('own', [1025, 4097, 2049, 1025][i / 3]! + index, () => true);
      else allocated.push(await s.nextSequence('own'));
    }));
    return allocated;
  }, index)));
  const all = allocations.flat(); assert.equal(new Set(all).size, all.length);
  const after = await first!.evaluate(async () => {
    const s = window.sequenceStorage;
    const final = await s.nextSequence('own');
    await s.advanceSequenceFloor('own', 1, () => true);
    const lower = await s.read<number>('sequence:own');
    let current = true;
    const stale = s.advanceSequenceFloor('own', 8193, () => current); current = false;
    let rejected = false; try { await stale; } catch { rejected = true; }
    return { final, lower, rejected, unchanged: await s.read('sequence:own'), other: await s.read('sequence:other') };
  });
  assert.ok(after.final >= 4098 && all.every(value => value < after.final));
  assert.equal(after.lower, after.final); assert.equal(after.rejected, true); assert.equal(after.unchanged, after.final); assert.equal(after.other, 90);
  const invalid = await second!.evaluate(async () => {
    const s = window.sequenceStorage; let rejected = 0;
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, Infinity]) {
      try { await s.advanceSequenceFloor('own', value, () => true); } catch { rejected++; }
    }
    await s.write('sequence:corrupt', 'unsafe');
    try { await s.advanceSequenceFloor('corrupt', 1025, () => true); } catch { rejected++; }
    return { rejected, corrupt: await s.read('sequence:corrupt') };
  });
  assert.equal(invalid.rejected, 6); assert.equal(invalid.corrupt, 'unsafe');
});
