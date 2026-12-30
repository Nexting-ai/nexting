import {createReadStream} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {MacBackend} from './macos.js';
import {LinuxBackend} from './linux.js';
import {TerminalSessionManager} from './manager.js';
import {listenPrivateIpc,unixPeerCredentials} from './ipc.js';
import {SupervisorEndpoint} from './supervisor.js';
import {createWindowsBackend} from '../native/windows/adapter.js';
import {listenWindowsPrivateIpc} from '../native/windows/ipc.js';
import {parseIpcJson} from './strict-json.js';
import {unprivilegedUid} from './unix.js';

async function readBootstrap(ownedStdin: boolean): Promise<string> {
 const stream = createReadStream('', { fd: ownedStdin ? 0 : 3, autoClose: true, encoding: 'utf8' });
 let text = '';
 for await (const chunk of stream) {
  text += chunk;
  if (Buffer.byteLength(text) > 8192) throw Error('bootstrap_limit');
  if (ownedStdin && text.endsWith('\n')) return text.slice(0, -1);
 }
 if (ownedStdin) throw Error('bootstrap_incomplete');
 return text;
}

/** The private inherited bootstrap carries the nonce, never the command line or environment. */
async function main(){
 const ownedStdin = process.platform === 'win32' && process.argv[2] === '--owned-stdin';
 const raw:unknown=parseIpcJson(await readBootstrap(ownedStdin));
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('bootstrap_schema');
 const config=raw as Record<string,unknown>;
 if(Object.keys(config).sort().join()!=='accountId,hostId,nonce,osOwner,osSession,socketPath'||Object.values(config).some(v=>typeof v!=='string'))throw Error('bootstrap_schema');
 const value=(key:string)=>String(config[key]);
 const platform=process.platform;
 if(platform!=='darwin'&&platform!=='win32'&&platform!=='linux')throw Error('native_backend_unavailable');
 const native=fileURLToPath(new URL('../native/'+(platform==='darwin'?'macos':platform==='win32'?'windows':'linux')+'/bin/',import.meta.url));
 const backendOptions={nativeDirectory:native};
 const backend=platform==='darwin'?new MacBackend(backendOptions):platform==='linux'?new LinuxBackend(backendOptions):createWindowsBackend(backendOptions);
 const manager=new TerminalSessionManager({identity:{accountId:value('accountId'),hostId:value('hostId')},osOwner:value('osOwner'),osSession:value('osSession'),backend});
 const endpoint=new SupervisorEndpoint(manager);
 const onRequest=(request:unknown,send:(response:unknown)=>boolean,_disconnect:()=>void,receivedAt:number)=>endpoint.request(request,send,receivedAt);
 const onDisconnect=()=>{void endpoint.disconnect();};
 if(platform!=='win32')await listenPrivateIpc({path:value('socketPath'),nonce:value('nonce'),uid:unprivilegedUid(),verifyPeer:async socket=>(await unixPeerCredentials(join(native,'proc-session'),socket)).uid,onRequest,onDisconnect});
 else await listenWindowsPrivateIpc({path:value('socketPath'),nonce:value('nonce'),nativeDirectory:native,onRequest,onDisconnect});
 process.stdout.write(JSON.stringify({event:"terminal.manager.ready"})+"\n");
 // No SIGTERM success fiction: explicit supervisor stopAll must obtain actual receipts.
}
main().catch(()=>{process.stderr.write('terminal_host_start_failed\n');process.exitCode=1;});
