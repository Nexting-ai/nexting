import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createWindowsBackend} from './adapter.js';
const enabled=process.platform==='win32'&&process.env.NEXTING_TERMINAL_WINDOWS_TEST==='1';
test('real fenced ConPTY preserves UTF8, resize, pause and confirms owned Job empty',{skip:!enabled,timeout:30000},async()=>{
 let output='';let outputEvents=0;const backend=createWindowsBackend({nativeDirectory:fileURLToPath(new URL('./bin/',import.meta.url))});const session=await backend.create({cols:80,rows:24},{output:bytes=>{output+=Buffer.from(bytes).toString('utf8');outputEvents++;},exit:()=>{}});
 try{assert.ok(session.pid>0);assert.match(session.shell,/Windows PowerShell/);await new Promise(r=>setTimeout(r,100));assert.equal(output,'');await session.activate();await session.write(Buffer.from("[Console]::WriteLine('nexting-'+[char]0x4e2d+[char]0x6587)\r"));
  const until=Date.now()+5000;while(!output.includes('nexting-中文')&&Date.now()<until)await new Promise(r=>setTimeout(r,20));assert.ok(output.includes('nexting-中文'));
  await session.resize({cols:100,rows:30});session.pause();const paused=outputEvents;await session.write(Buffer.from("1..500 | ForEach-Object { [Console]::WriteLine('bounded-output') }\r"));await new Promise(r=>setTimeout(r,100));assert.equal(outputEvents,paused);session.resume();
 }finally{const receipt=await session.stop(5000);assert.equal(receipt.confirmed,true,receipt.reason);}
});
