// Build from the selected checkout. Never install or change a running service.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));
const env = process.env;
function run(dir, command, ...args) {
  console.log('>', dir, command, ...args);
  execFileSync(command, args, { cwd: resolve(root, dir), stdio: 'inherit' });
}
function npm(dir, ...args) {
  if (!env.npm_execpath) throw Error('Use npm run self-build -- <target>');
  run(dir, process.execPath, env.npm_execpath, ...args);
}
function artifact(file) {
  const full = resolve(root, file);
  console.log(full, 'sha256', createHash('sha256').update(readFileSync(full)).digest('hex'));
}
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const targets = {
  mac() {
    if (process.platform !== 'darwin') throw Error('Community for Mac requires macOS and Xcode');
    const desktop = 'apps/nexting/desktop';
    const swift = (dir, product) => {
      const args = env.SWIFT_WRAPPER ? ['community-' + product] : [];
      const command = env.SWIFT_WRAPPER || 'swift';
      run(dir, command, ...args, 'build', '-c', 'release', '--jobs', '2', '--product', product);
      return execFileSync(command, [...args, 'build', '-c', 'release', '--show-bin-path'],
        {cwd:resolve(root,dir), encoding:'utf8'}).trim();
    };
    // Do not change system services, sign in or install the app.
    for (const dir of ['packages/harness', 'packages/bridge/cc-bridge', 'packages/bridge/desktop-bridge',
      'packages/relay', 'apps/web', desktop]) npm(dir,'ci','--ignore-scripts');
    for (const dir of ['packages/bridge/cc-bridge', 'packages/bridge/desktop-bridge', 'packages/relay', 'apps/web']) {
      npm(dir, 'run', 'build');
    }
    env.COMMUNITY_MAC_BUILD = swift('apps/nexting/mac', 'CommunityMac');
    env.COMMUNITY_REMOTE_BUILD = swift('packages/remote-protocol', 'NextingRealtime');
    run(desktop, process.execPath, 'node_modules/electron/install.js');
    npm(desktop, 'run', 'typecheck');
    npm(desktop, 'run', 'build');
    npm(desktop, 'test');
    npm(desktop, 'run', 'package:mac');
    artifact(resolve(root,desktop,env.COMMUNITY_OUTPUT || 'release','Nexting Community.app/Contents/Resources/source.json'));
  },
  computer() {
    npm('.', 'run', 'deps');
    npm('.', 'run', 'build');
    console.log('Check installed engines with npm run computer -- check');
  },
  web() {
    npm('apps/web', 'ci');
    npm('apps/web', 'run', 'build');
    artifact('apps/web/dist/assets/app.js');
  },
  'android-community'() {
    npm('apps/web', 'ci');
    targets.android('apps/nexting/android', 'personal');
  },
  android(project = 'apps/android', variant = 'debug') {
    run(project, env.GRADLE_BIN || 'gradle', '--no-daemon', variant === 'personal' ? 'assemblePersonal' : 'assembleDebug');
    const dir = project + '/build/outputs/apk/' + variant;
    const apks = readdirSync(resolve(root, dir)).filter(file => file.endsWith('.apk'));
    if (apks.length !== 1) throw Error('Expected exactly one ' + variant + ' APK');
    artifact(dir + '/' + apks[0]);
  },
  'ios-community'() { targets.ios('NextingCommunity'); },
  ios(scheme = 'AgentControlLite') {
    if (process.platform !== 'darwin') throw Error('iOS builds require macOS and Xcode');
    npm('apps/web', 'ci');
    // Give the simulator its own project so a locally signed project is preserved.
    const spec = resolve(root, 'apps/ios/.self-build.yml');
    writeFileSync(spec, 'include: [project.yml]\nname: SelfBuildSimulator\n', { flag: 'wx' });
    try { run('apps/ios', 'xcodegen', 'generate', '--spec', '.self-build.yml'); }
    finally { unlinkSync(spec); }
    // Both phone targets store pairing grants in the Keychain. A simulator
    // build without a signed app identity compiles but cannot save them.
    const args = ['-project', 'SelfBuildSimulator.xcodeproj', '-scheme', scheme,
      '-destination', 'generic/platform=iOS Simulator', '-configuration', 'Debug',
      'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGN_IDENTITY=-', 'DEVELOPMENT_TEAM=', 'build'];
    if (env.SIMULATOR_DERIVED_DATA) args.push('-derivedDataPath', resolve(env.SIMULATOR_DERIVED_DATA));
    if (env.XCODEBUILD_WRAPPER) run('apps/ios', env.XCODEBUILD_WRAPPER,
      scheme === 'NextingCommunity' ? 'oss-community-simulator' : 'oss-client-simulator', ...args);
    else run('apps/ios', 'xcodebuild', ...args);
    console.log('Ad hoc signed for the simulator only. Use your own team and separate bundle ID in Xcode for a phone.');
  },
  terminal() {
    for (const dir of ['shared/managed-pty', 'packages/managed-pty-host', 'shared/remote-terminal', 'packages/terminal-host']) {
      npm(dir, 'ci');
      if (dir === 'packages/managed-pty-host') npm(dir, 'run', 'prepare:pty');
      if (dir === 'packages/terminal-host') {
        run(dir, process.execPath, 'scripts/prepare-pty.mjs');
        if (['darwin', 'linux'].includes(process.platform)) npm(dir, 'run', 'build:native');
      }
      npm(dir, 'run', 'typecheck');
      npm(dir, 'run', 'build');
      npm(dir, 'test');
    }
    artifact('shared/remote-terminal/dist/browser/manifest.json');
    artifact('packages/terminal-host/dist/cli.js');
  },
};
const [target, ...extra] = process.argv.slice(2);
if (!Object.hasOwn(targets, target) || extra.length) {
  console.error('Usage: npm run self-build -- ' + Object.keys(targets).join('|'));
  process.exit(2);
}
const revision = git('rev-parse','HEAD');
const dirty = () => Boolean(git('status','--porcelain','--untracked-files=normal'));
const modified = dirty();
console.log('Source', revision, modified ? '(local changes)' : '(clean)');
targets[target]();
if (git('rev-parse','HEAD') !== revision || (!modified && dirty())) throw Error('Source changed during build');
console.log('Built', target, 'from', revision, modified ? 'with local changes' : '');
