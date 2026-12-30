import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {MacBackend} from '../src/macos.js';
import {NativeIdentityHelper} from '../src/process-identity.js';
import type {BackendSession,Exit} from '../src/backend.js';
const native=resolve('native/macos/bin');
const until=async(check:()=>boolean)=>{const end=performance.now()+8000;while(!check()){if(performance.now()>end)throw Error('fixture_deadline');await new Promise<void>(resolve=>setImmediate(resolve));}};
test('large immediate shell exit drains every final byte before exit and preserves another PTY',{skip:process.platform!=='darwin',timeout:20000},async()=>{
 const directory=await mkdtemp(join(tmpdir(),'nt-drain-'));const home=join(directory,'home');await mkdir(home,{mode:0o700});
 const backend=new MacBackend({nativeDirectory:native,isolatedTest:{home,shell:'/bin/bash'}});
 let output='',atExit='',exit:Exit|undefined,session:BackendSession|undefined,sentinel:BackendSession|undefined;
 const token=randomUUID(),begin=`BEGIN_${token}`,end=`END_${token}`,line='x'.repeat(240),rows=4096;
 const script=join(home,'synthetic-final.sh');await writeFile(script,`printf '${begin}\\n'\n/usr/bin/awk 'BEGIN { for(i=0;i<${rows};i++) printf "%08d:${line}\\n", i }'\nprintf '${end}\\n'\n`,{mode:0o700});
 try {
  session=await backend.create({cols:80,rows:24},{output:bytes=>{output+=Buffer.from(bytes).toString();},exit:value=>{exit=value;atExit=output;}});
  sentinel=await backend.create({cols:80,rows:24},{output:()=>{},exit:()=>{}});
  await session.activate();await sentinel.activate();await until(()=>output.includes('TEST>'));
  await session.write(Buffer.from(`. '${script}'; exit\r`));await until(()=>exit!==undefined);
  assert.equal(exit!.outputComplete,undefined);assert.equal(exit!.exitCode,0);
  const expected=begin+'\r\n'+Array.from({length:rows},(_,i)=>String(i).padStart(8,'0')+':'+line+'\r\n').join('')+end+'\r\n';
  assert(atExit.includes(expected),`final stream incomplete: observed ${Buffer.byteLength(atExit)}, expected body ${Buffer.byteLength(expected)}`);
  assert(!output.includes('__NEXTING_DRAIN_'),'private marker leaked into terminal');
  const helper=new NativeIdentityHelper(join(native,'proc-session'));const other=await helper.inspect(sentinel.pid,performance.now()+1000);assert(!('error'in other));
  const stopped=await session.stop();assert(stopped.confirmed,JSON.stringify(stopped));
  console.log('drain_evidence',JSON.stringify({sessionPid:session.pid,sentinelPid:sentinel.pid,expectedBytes:Buffer.byteLength(expected),bytesAtExit:Buffer.byteLength(atExit),outputComplete:true,stopped,other}));
 } finally {
  const stopped=session&&await session.stop(),other=sentinel&&await sentinel.stop();
  console.log('drain_cleanup',JSON.stringify({pid:session?.pid,stopped,sentinel:sentinel?.pid,other}));
  if(stopped)assert(stopped.confirmed,JSON.stringify(stopped));if(other)assert(other.confirmed,JSON.stringify(other));
 }
});
