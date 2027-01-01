import { build } from 'esbuild';
import { readFile, mkdir, copyFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../',import.meta.url));
// Verify executable distributions as well as versions for the private ABI.
const distribution = JSON.parse(await readFile(root+'fixtures/distribution-sha256.json','utf8'));
for (const [name,hash] of Object.entries(distribution)) {
  if (createHash('sha256').update(await readFile(root+name)).digest('hex') !== hash) throw Error('distribution_hash_mismatch: '+name);
}
const pins = Object.fromEntries(['snapshot.cjs','framer.cjs'].map(name => [name,distribution['private/'+name]]));
await mkdir(root+'dist/browser',{recursive:true});
await build({ absWorkingDir:root, entryPoints:['src/browser.ts'], outfile:'dist/browser/terminal.js', bundle:true, platform:'browser',format:'iife',globalName:'NextingTerminal',target:'es2022',legalComments:'eof',minify:false });
await build({ absWorkingDir:root, entryPoints:['src/page.ts'], outfile:'dist/browser/page.js', bundle:true, platform:'browser',format:'iife',target:'es2022',legalComments:'eof',minify:false });
await copyFile(root+'node_modules/@xterm/xterm/css/xterm.css',root+'dist/browser/xterm.css');
await copyFile(root+'assets/index.html',root+'dist/browser/index.html');
await copyFile(root+'assets/page.css',root+'dist/browser/page.css');
await copyFile(root+'NOTICE',root+'dist/browser/NOTICE');
const files = {};
for (const name of ['terminal.js','page.js','xterm.css','page.css','index.html','NOTICE']) files[name] = createHash('sha256').update(await readFile(root+'dist/browser/'+name)).digest('hex');
await writeFile(root+'dist/browser/manifest.json',JSON.stringify({protocol:1,engine:'6.0.0',adapter:pins,distribution,files},null,2)+'\n');
console.log('Built offline terminal resources and SHA256 manifest (no native resource copies).');
