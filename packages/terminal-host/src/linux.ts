import {constants} from 'node:fs';
import {access, lstat} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {userInfo} from 'node:os';
import {dirname, join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import type * as Pty from 'node-pty';
import type {Backend, BackendSession, Exit, Size} from './backend.js';
import {unixPeerCredentials} from './ipc.js';
import {NativeIdentityHelper, runHelper} from './process-identity.js';
import {createUnixSession, unprivilegedUid} from './unix.js';

const require = createRequire(import.meta.url);
const systemShell = /^\/(?:usr\/)?bin\/(?:bash|zsh|sh|dash|fish)$/;

export interface LinuxBackendOptions {
 nativeDirectory?: string;
 /** Test-only construction never comes from IPC or a remote frame. */
 isolatedTest?: {home: string};
}

export class LinuxBackend implements Backend {
 constructor(private readonly options: LinuxBackendOptions = {}) {}

 async create(size: Size, events: {output(bytes: Uint8Array): void; exit(exit: Exit): void}): Promise<BackendSession> {
  if (process.platform !== 'linux') throw Error('native_backend_unavailable');
  const uid = unprivilegedUid();
  const info = userInfo();
  const home = this.options.isolatedTest?.home ?? info.homedir;
  const shell = this.options.isolatedTest ? '/bin/bash' : info.shell;
  if (!shell || !systemShell.test(shell)) throw Error('unsupported_login_shell');
  await access(shell, constants.X_OK);

  const pkg = require('node-pty/package.json') as {version: string};
  if (pkg.version !== '1.1.0') throw Error('node_pty_version');
  const addon = join(dirname(require.resolve('node-pty/package.json')), 'build', 'Release', 'pty.node');
  if (!(await lstat(addon)).isFile()) throw Error('unsupported_native_layout');
  require(addon);
  const pty = require('node-pty') as typeof Pty;
  const native = this.options.nativeDirectory ?? fileURLToPath(new URL('../native/linux/bin/', import.meta.url));
  const helper = new NativeIdentityHelper(join(native, 'proc-session'), 'pidfd');
  const probe = await runHelper(helper.executable, ['probe'], performance.now() + 1000);
  if (!probe || typeof probe !== 'object' || !('pidfd' in probe) || probe.pidfd !== true) throw Error('linux_pidfd_unavailable');

  const env = {
   PATH: '/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin',
   HOME: home,
   SHELL: shell,
   USER: info.username,
   LOGNAME: info.username,
   LANG: 'C.UTF-8',
   TERM: 'xterm-256color',
   ...(this.options.isolatedTest ? {HISTFILE: '/dev/null', PS1: 'TEST> '} : {}),
  };
  return createUnixSession({
   uid, pty, native, helper, shell, home, env,
   isolatedTest: !!this.options.isolatedTest,
   async verifyPeer(socket, pid) {
    const peer = await unixPeerCredentials(helper.executable, socket);
    return pid !== undefined && peer.uid === uid && peer.pid === pid;
   },
  }, size, events);
 }
}
