import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
// cc-bridge sits next to this folder or below packages/bridge/.
const bridge = [new URL('../../cc-bridge/', import.meta.url), new URL('../../../../../packages/bridge/cc-bridge/', import.meta.url)]
  .find(folder => existsSync(new URL('dist/kimi/windows-process-scope.js', folder)));
const { windowsStartup } = await import(new URL('dist/kimi/windows-process-scope.js', bridge));
const [helper, directory, fixture, nonce] = process.argv.slice(2);
const child = spawn(helper, ['--stdio-v1', `${directory}/receipt.json`, String(process.pid), `${directory}/stop`, nonce], { stdio: ['pipe', 'ignore', 'ignore'], detached: true, windowsHide: true });
writeFileSync(`${directory}/helper.pid`, String(child.pid));
child.stdin.on('error', () => {});
child.stdin.write(windowsStartup(process.execPath, directory, [fixture, directory, 'root', 'blocked']));
child.stdin.write(Buffer.alloc(8 * 1024 * 1024));
setInterval(() => {}, 1000);
