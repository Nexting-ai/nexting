import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../apps/ios/Config/bundle-session.sh', import.meta.url));

test('the Xcode bundle phase selects Node and sets the protocol for each target', {
  skip: process.platform === 'win32',
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'simulator build '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ios = join(root, 'ios');
  const web = join(root, 'web');
  const tools = join(root, 'local tools');
  for (const dir of [ios, web, tools]) mkdirSync(dir);
  const node = join(tools, 'node');
  symlinkSync(process.execPath, node);
  writeFileSync(join(web, 'build-native.mjs'), `
    import { writeFileSync } from 'node:fs';
    writeFileSync(process.argv[2], process.env.COMMUNITY_MOBILE);
  `);
  const run = (target, env) => {
    const folder = target + '.app';
    mkdirSync(join(root, folder), { recursive: true });
    return spawnSync('/bin/sh', [script], { encoding: 'utf8', env: {
      SRCROOT: ios, TARGET_NAME: target, TARGET_BUILD_DIR: root,
      UNLOCALIZED_RESOURCES_FOLDER_PATH: folder, ...env,
    } });
  };
  const output = target => join(root, target + '.app', 'SessionProtocol.js');
  const bad = run('NextingCommunity', { PATH: tools, NODE_BINARY: join(tools, 'missing') });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /NODE_BINARY/);
  assert.equal(existsSync(output('NextingCommunity')), false);
  const community = run('NextingCommunity', { PATH: '/usr/bin:/bin', NODE_BINARY: node });
  assert.equal(community.status, 0, community.stderr);
  assert.equal(readFileSync(output('NextingCommunity'), 'utf8'), '1');
  const lite = run('AgentControlLite', { PATH: tools, COMMUNITY_MOBILE: '1' });
  assert.equal(lite.status, 0, lite.stderr);
  assert.equal(readFileSync(output('AgentControlLite'), 'utf8'), '0');
});
