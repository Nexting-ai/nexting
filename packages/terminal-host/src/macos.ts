import {lstat,access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {userInfo} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import type * as Pty from 'node-pty';
import type {Backend,BackendSession,Size,Exit} from './backend.js';
import {NativeIdentityHelper} from './process-identity.js';
import {createUnixSession,unprivilegedUid} from './unix.js';
const require=createRequire(import.meta.url);
export function childEnvironment(home:string,shell:string):Record<string,string>{
 // Allowlist instead of attempting to enumerate every vendor token/debug variable.
 return {PATH:'/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:home,ZDOTDIR:home,SHELL:shell,USER:userInfo().username,LOGNAME:userInfo().username,LANG:'en_US.UTF-8',TERM:'xterm-256color'};
}
export interface MacBackendOptions {
 nativeDirectory?:string;
 /** Test harness only. Trusted construction, never exposed by IPC or remote frames. */
 isolatedTest?:{home:string;shell:'/bin/zsh'|'/bin/bash'};
}
export class MacBackend implements Backend {
 constructor(private readonly options:MacBackendOptions={}){}
 async create(size:Size,events:{output(bytes:Uint8Array):void;exit(exit:Exit):void}):Promise<BackendSession>{
  if(process.platform!=='darwin')throw Error('native_backend_unavailable');
  const uid=unprivilegedUid();
  const pty=require('node-pty') as typeof Pty;
  const info=userInfo();const shell=this.options.isolatedTest?.shell??info.shell;const home=this.options.isolatedTest?.home??info.homedir;
  if(shell!=='/bin/zsh'&&shell!=='/bin/bash')throw Error('unsupported_login_shell');
  await access(shell,constants.X_OK);
  const version=require('node-pty/package.json') as {version:string};if(version.version!=='1.1.0')throw Error('node_pty_version');
  // Exact pinned node-pty darwin spawn helper; no glob/chmod/fallback.
  const loader=require('node-pty/lib/utils.js') as {loadNativeModule(name:string):{dir:string}};
  const selected=loader.loadNativeModule('pty').dir;
  if(!['../build/Release/','../build/Debug/',`../prebuilds/darwin-${process.arch}/`].includes(selected))throw Error('unsupported_native_layout');
  const spawnHelper=resolve(dirname(require.resolve('node-pty/lib/unixTerminal.js')),selected,'spawn-helper').replace('app.asar','app.asar.unpacked').replace('node_modules.asar','node_modules.asar.unpacked');
  const helperStat=await lstat(spawnHelper);if(!helperStat.isFile()||helperStat.isSymbolicLink())throw Error('invalid_spawn_helper');await access(spawnHelper,constants.X_OK);
  const native=this.options.nativeDirectory??fileURLToPath(new URL('../native/macos/bin/',import.meta.url));
  const helper=new NativeIdentityHelper(join(native,'proc-session'));
  const env=childEnvironment(home,shell);
  if(this.options.isolatedTest){env.HISTFILE='/dev/null';env.PROMPT='TEST> ';env.PS1='TEST> ';}
  return createUnixSession({uid,pty,native,helper,shell,home,env,isolatedTest:!!this.options.isolatedTest},size,events);
 }
}
