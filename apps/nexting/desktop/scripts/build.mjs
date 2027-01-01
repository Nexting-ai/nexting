import { build } from 'vite'
import { access,chmod } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join,resolve } from 'node:path'

const require = createRequire(import.meta.url)
const root = resolve(import.meta.dirname,'..')
const repo = resolve(root,'../../..')
const files = ['apps/web/dist/index.html','apps/web/dist/assets/app.js','packages/relay/dist/server.js',
  'packages/bridge/cc-bridge/dist/selfhost-cli.js','packages/bridge/desktop-bridge/dist/selfhost-cli.js']
for (const path of files) {
  try { await access(join(repo,path)) }
  catch { throw new Error('Missing public dependency ' + path + '. Run npm run build from the repository root first.') }
}
if (process.platform === 'darwin') {
  await chmod(join(root,'node_modules/node-pty/prebuilds/darwin-'+process.arch+'/spawn-helper'),0o755)
}

await build({
  configFile:false,root,base:'/',envDir:false,publicDir:false,
  resolve:{ dedupe:['react','react-dom'],alias:[{find:/^@xterm\/xterm$/,replacement:require.resolve('@xterm/xterm')}] },
  build:{outDir:join(root,'dist/renderer'),emptyOutDir:true,sourcemap:false,target:'es2022'},
})
