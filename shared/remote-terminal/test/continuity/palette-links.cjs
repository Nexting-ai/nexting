'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),{Terminal}=require('@xterm/headless'),S=require('../../private/snapshot.cjs');
const make=()=>S.prepare(new Terminal({cols:20,rows:6,scrollback:8,allowProposedApi:true}),'6.0.0');const write=(t,s)=>new Promise(r=>t.write(s,r));const E='\x1b';
const results=[];
(async()=>{
 const h=make(),b=make();await write(h,E+']4;1;#112233;200;rgb:ff/aa/00\x07'+E+']10;#abcdef\x07'+E+']11;#010203\x07'+E+']12;#123456\x07RED'+E+'[38;5;200mTEXT');
 const snapshot=S.capture(h,'6.0.0');assert.deepEqual(snapshot.palette.colors[1],[17,34,51]);assert.deepEqual(snapshot.palette.colors[200],[255,170,0]);S.restore(b,JSON.parse(JSON.stringify(snapshot)),'6.0.0');
 const ha=[],ba=[];h.onData(x=>ha.push(x));b.onData(x=>ba.push(x));
 const queries=E+']4;1;?;200;?\x07'+E+']10;?\x07'+E+']11;?\x07'+E+']12;?\x07';await write(h,queries);await write(b,queries);
 assert.deepEqual(ba,ha);assert.deepEqual(ha,[E+']4;1;rgb:1111/2222/3333'+E+'\\',E+']4;200;rgb:ffff/aaaa/0000'+E+'\\',E+']10;rgb:abab/cdcd/efef'+E+'\\',E+']11;rgb:0101/0202/0303'+E+'\\',E+']12;rgb:1212/3434/5656'+E+'\\']);
 await write(h,E+']104;1\x07'+E+']110\x07'+E+']111\x07'+E+']112\x07');await write(b,E+']104;1\x07'+E+']110\x07'+E+']111\x07'+E+']112\x07');assert.deepEqual(S.capture(b,'6.0.0'),S.capture(h,'6.0.0'));assert.deepEqual(S.capture(b,'6.0.0').palette.colors[1],[204,0,0]);
 await write(h,E+']104\x07');await write(b,E+']104\x07');assert.deepEqual(S.capture(b,'6.0.0').palette.colors,S.defaultPalette());results.push({name:'dynamic-palette-set-query-reset',status:'PASS'});h.dispose();b.dispose();
 for(const id of ['', 'id=shared']){
 const h=make(),b=make();const open=E+']8;'+id+';https://example.invalid/path\x07';await write(h,open+'LINK');const snapshot=S.capture(h,'6.0.0');S.restore(b,snapshot,'6.0.0');
 const hid=h._core._inputHandler._curAttrData.extended.urlId,bid=b._core._inputHandler._curAttrData.extended.urlId;assert.equal(bid,hid);assert.deepEqual(JSON.parse(JSON.stringify(b._core._oscLinkService.getLinkData(bid))),JSON.parse(JSON.stringify(h._core._oscLinkService.getLinkData(hid))));
 for(const suffix of ['\r\nMORE'+E+']8;;\x07',open+'AGAIN'+E+']8;;\x07','\r\n'.repeat(50)]){await write(h,suffix);await write(b,suffix);assert.deepEqual(S.capture(b,'6.0.0'),S.capture(h,'6.0.0'));}
 assert.equal(h._core._oscLinkService._dataByLinkId.size,0);assert.equal(b._core._oscLinkService._dataByLinkId.size,0);results.push({name:'link-restore-reuse-trim-'+(id||'anonymous'),status:'PASS'});h.dispose();b.dispose();
 }
 const host=make(),viewer=make();S.suppressViewerReplies(viewer);const replies=[];viewer.onData(x=>replies.push(x));await write(host,E+']4;1;#112233\x07');S.restore(viewer,S.capture(host,'6.0.0'),'6.0.0');await write(viewer,E+']4;1;?\x07');assert.equal(replies.length,0);results.push({name:'palette-query-viewer-suppression',status:'PASS'});host.dispose();viewer.dispose();
 fs.writeFileSync(require('node:path').join(process.env.TERMINAL_TEST_REPORT_DIR, 'palette-links.json'),JSON.stringify({passed:results.length,failed:0,results},null,2));console.log(results);
})();
