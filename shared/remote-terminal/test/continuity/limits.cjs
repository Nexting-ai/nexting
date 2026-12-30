'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),{Terminal}=require('@xterm/headless'),S=require('../../private/snapshot.cjs');
const write=(t,s)=>new Promise(r=>t.write(s,r)),make=(cols=400,rows=200,scrollback=1000)=>S.prepare(new Terminal({cols,rows,scrollback,allowProposedApi:true}),'6.0.0');
const viewport=t=>Array.from({length:t.rows},(_,i)=>t.buffer.active.getLine(t.buffer.active.baseY+i).translateToString(false));
(async()=>{const result=[];const h=make(),b=make();
 const row='中'.repeat(190)+'01234567890123456789';await write(h,'\x1b[1;38;2;255;128;64;48;2;32;64;128m'+Array.from({length:1200},(_,i)=>row+'\r\n').join(''));
 await write(h,'\x1b[?1049h'+Array.from({length:200},()=>row+'\r\n').join(''));
 const before=viewport(h),snap=S.capture(h,'6.0.0'),bytes=Buffer.byteLength(JSON.stringify(snap));assert(bytes<=8*1024*1024);assert(snap.historyDropped>0);S.restore(b,S.decodeSnapshot(JSON.stringify(snap)),'6.0.0');assert.deepEqual(viewport(b),before);
 for(const suffix of ['\x1b[?1049l','\x1b[3;5r\x1b[5;1H\nX','\x1b[r\r\nTAIL']){await write(h,suffix);await write(b,suffix);assert.deepEqual(viewport(b),viewport(h));assert.equal(b.buffer.active.cursorX,h.buffer.active.cursorX);assert.equal(b.buffer.active.cursorY,h.buffer.active.cursorY);}
 result.push({name:'400x200-two-buffers-history-trim',status:'PASS',bytes,historyDropped:snap.historyDropped,retainedNormalRows:snap.normal.lines.length});
 assert.throws(()=>S.capture(h,'6.0.0',{maxBytes:100}),/current_screen_exceeds_snapshot_budget/);assert.deepEqual(viewport(h),viewport(b));result.push({name:'never-truncate-current-screen',status:'PASS'});
 const clean=make(20,6,32);await write(clean,'OLD\r');const s=S.capture(clean,'6.0.0');assert.throws(()=>S.restore(clean,s,'6.0.0'),/restore_requires_new/);result.push({name:'reject-used-target-even-at-column-zero',status:'PASS'});clean.dispose();h.dispose();b.dispose();
 fs.writeFileSync(require('node:path').join(process.env.TERMINAL_TEST_REPORT_DIR, 'limits.json'),JSON.stringify({results:result,node:process.version,rss:process.memoryUsage().rss},null,2));console.log(result);
})();
