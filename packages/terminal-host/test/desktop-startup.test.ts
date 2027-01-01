import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Writable } from 'node:stream';

const entry = process.env.NEXTING_TERMINAL_TEST_ENTRY ?? resolve('dist/cli.js');
const node = process.env.NEXTING_TERMINAL_TEST_NODE ?? process.execPath;
function packet(value: unknown) { const bytes = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4); header.writeUInt32BE(bytes.length); return Buffer.concat([header, bytes]); }

test('bundled manager startup never imports the Mac PTY addon before platform/backend selection', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'nt-boot-'));
 try {
  const loader = join(dir, 'guard.mjs');
  await writeFile(loader, 'export function resolve(specifier, context, next) { if (specifier === "node-pty") throw Error("MAC_ADDON_IMPORTED_AT_STARTUP"); return next(specifier, context); }');
  const child = spawn(node, ['--experimental-loader', pathToFileURL(loader).href, entry], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr!.on('data', bytes => { stderr += bytes; });
  (child.stdio[3] as Writable).end('{}');
  const code = await new Promise<number | null>(resolve => child.once('close', resolve));
  assert.equal(code, 1); assert.match(stderr, /terminal_host_start_failed/); assert.doesNotMatch(stderr, /MAC_ADDON_IMPORTED_AT_STARTUP/);
 } finally { await rm(dir, { recursive: true, force: true }); }
});

const linuxNativeHelper = resolve(dirname(entry), '../native/linux/bin/proc-session');
const linuxNative = process.platform === 'linux' && (process.env.NEXTING_TERMINAL_TEST_LINUX_NATIVE === '1' || existsSync(linuxNativeHelper));
const windowsNative = process.platform === 'win32' && process.env.NEXTING_TERMINAL_TEST_WINDOWS_NATIVE === '1';
test('manager publishes ready only after the private socket listens and accepts one authenticated supervisor', { skip: process.platform !== 'darwin' && !linuxNative && !windowsNative, timeout: 15000 }, async () => {
 const dir = await mkdtemp(join(tmpdir(), 'nt-boot-'));
 const socketPath = windowsNative ? '\\\\.\\pipe\\nexting-terminal-test-' + randomUUID() : join(dir, 's');
 const nonce = randomUUID().replaceAll('-', '').repeat(2);
 const child = spawn(node, [entry], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: windowsNative ? process.env : { PATH: '/usr/bin:/bin', HOME: dir } });
 let stderr = ''; child.stderr!.on('data', bytes => { stderr += bytes; });
 const closed = new Promise(resolve => child.once('close', resolve));
 let socket: ReturnType<typeof createConnection> | undefined;
 try {
  const ready = new Promise<void>((resolve, reject) => {
   let stdout = '';
   child.stdout!.on('data', data => { stdout += data; if (stdout === '{"event":"terminal.manager.ready"}\n') resolve(); });
   child.once('error', reject); child.once('exit', code => reject(Error(`manager exited ${code}: ${stderr}`)));
  });
  (child.stdio[3] as Writable).end(JSON.stringify({ accountId: 'test-account', hostId: 'test-host', osOwner: windowsNative ? 'S-1-5-21-1-1-1-1001' : String(process.getuid!()), osSession: 'test-session', socketPath, nonce }));
  await ready;
  socket = createConnection(socketPath);
  const replies: Record<string, unknown>[] = []; let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
   buffer = Buffer.concat([buffer, chunk]);
   while (buffer.length >= 4 && buffer.length >= buffer.readUInt32BE(0) + 4) { const size = buffer.readUInt32BE(0); replies.push(JSON.parse(buffer.subarray(4, size + 4).toString())); buffer = buffer.subarray(size + 4); }
  });
  socket.on('error', () => {});
  socket.write(packet({ type: 'hello', nonce }));
  const wait = async (count: number) => { for (let attempt = 0; replies.length < count && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(replies.length, count); };
  await wait(1); assert.deepEqual(replies[0], { type: 'ready' });
  socket.write(packet({ requestId: 'list', kind: 'localList' })); await wait(2); assert.deepEqual(replies[1]!.sessions, []);
  socket.write(packet({ requestId: 'stop', kind: 'stopAll' })); await wait(3); assert.deepEqual(replies[2]!.receipts, []);
 } finally {
  socket?.destroy(); child.kill(); await closed;
  await rm(dir, { recursive: true, force: true });
 }
});
