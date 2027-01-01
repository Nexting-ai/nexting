import { build } from 'esbuild'
import path from 'node:path'
import assert from 'node:assert/strict'

const root = import.meta.dirname
assert(process.argv[2], 'Pass the path of the generated Android asset')
await build({
  absWorkingDir: root,
  entryPoints: ['native/android.js'],
  outfile: path.resolve(process.argv[2]),
  platform: 'browser',
  format: 'iife',
  target: 'chrome113',
  bundle: true,
  define: { __NAC_HOSTED_HOST__: '""', __NAC_TASKS__: 'true' },
  plugins: [
    {
      name: 'android-phone',
      setup(builder) {
        // Use the same phone protocol as iOS. The isolated JS runtime already
        // supplies WebCrypto, IndexedDB, WebSocket, fetch and the browser timers.
        builder.onResolve({ filter: /^\.\/(platform|crypto)\.js$/ }, ({ path: name, importer }) => {
          if (importer !== path.join(root, 'native/session.js')) return
          return { path: path.join(root, 'native/android-host.js') }
        })
        builder.onResolve({ filter: /^node:/ }, ({ path }) => ({ path, external: true, sideEffects: false }))
      },
    },
  ],
})
