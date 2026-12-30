import {build} from 'esbuild';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
// Bundle the controlled shared runtime, including its exact xterm distribution.
// Do not ship a Node entry that attempts to execute TS from node_modules.
const shared=new URL('../../../shared/remote-terminal/',import.meta.url);
const hashes=JSON.parse(await readFile(new URL('fixtures/distribution-sha256.json',shared),'utf8'));
for(const [path,hash]of Object.entries(hashes))if(createHash('sha256').update(await readFile(new URL(path,shared))).digest('hex')!==hash)throw Error('shared_distribution_mismatch');
await build({entryPoints:['src/index.ts','src/cli.ts'],outdir:'dist',platform:'node',format:'esm',bundle:true,external:['node-pty'],sourcemap:false,legalComments:'eof'});
