import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const [directory, role = 'root', scenario = 'idle'] = process.argv.slice(2);
writeFileSync(`${directory}/${role}.pid`, String(process.pid));
if (role !== 'leaf') spawn(process.execPath, [fileURLToPath(import.meta.url), directory, role === 'root' ? 'tool' : 'leaf', scenario], { stdio: 'ignore' });
if (role === 'root' && scenario !== 'blocked') {
  process.stdin.on('data', () => { if (scenario === 'exit') process.exit(7); });
  process.stdin.on('end', () => process.exit(0));
}
setInterval(() => {}, 1000);
