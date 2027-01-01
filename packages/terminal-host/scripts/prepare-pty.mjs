// node-pty 1.1.0 tarball's Darwin helper lacks executable mode. Prepare only exact pinned asset.
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {lstatSync,chmodSync} from 'node:fs';
const require=createRequire(import.meta.url);
if(process.platform==='darwin'){
 const pkg=require('node-pty/package.json');if(pkg.version!=='1.1.0')throw Error('unexpected node-pty version');
 const file=join(dirname(require.resolve('node-pty/package.json')),'prebuilds',`darwin-${process.arch}`,'spawn-helper');
 const stat=lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error('unexpected helper');chmodSync(file,0o755);
}
