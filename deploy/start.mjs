import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../packages/relay/dist/cli.js', import.meta.url));
const web = fileURLToPath(new URL('../apps/web/dist', import.meta.url));
const data = process.env.RELAY_DATA_DIR || '/data';
const state = path.join(data, 'service');
const owner = path.join(data, 'admin', 'owner.json');
const origin = new URL(process.env.PUBLIC_ORIGIN).origin;
async function exists(file) {
  try { await access(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
if (origin !== process.env.PUBLIC_ORIGIN) throw new Error('PUBLIC_ORIGIN must be the exact service origin');
if (!await exists(path.join(state, 'state.json'))) {
  const init = spawnSync(process.execPath, [cli, 'init', '--url', origin, '--data-dir', state,
    '--owner-output', owner, '--web-output', path.join(data, 'initial', 'browser.json')], { stdio: 'inherit' });
  if (init.status !== 0) process.exit(init.status ?? 1);
}
if (JSON.parse(await readFile(owner, 'utf8')).serverUrl !== origin) {
  throw new Error('Stored pairing belongs to a different service address.');
}
process.argv = [process.execPath, cli, 'serve', '--url', origin, '--data-dir', state, '--web-dir', web,
  '--host', process.env.RELAY_BIND_HOST || '0.0.0.0', '--port', process.env.RELAY_PORT || '7799'];
await import(pathToFileURL(cli).href);
