import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';

// Share the bridge's authoritative field registry and canonical AAD. Only its
// pure exports are imported. Fail the build if tree shaking leaves a Node API.
const result = await build({
  entryPoints: ['src/app.ts'], bundle: true, format: 'esm', platform: 'browser',
  target: ['es2022'], write: false, outfile: 'dist/assets/app.js',
  plugins: [{ name: 'pure-node-imports', setup(build) {
    // Built-in module imports have no application initialization. Used imports
    // would survive and fail the bundle inspection below; unused ones can go.
    build.onResolve({ filter: /^node:/ }, args => ({ path: args.path, external: true, sideEffects: false }));
  } }],
  metafile: true, minify: false,
  // The hosted relay host this build accepts (empty: none). Public name, not a secret.
  define: { __NAC_HOSTED_HOST__: JSON.stringify(process.env.NAC_HOSTED_HOST ?? '') },
});
const script = result.outputFiles[0].text;
if (/\b(?:from|import)\s*[('"].*node:|\brequire\s*\(|\bBuffer\b|\bprocess\./.test(script)) {
  throw new Error('Browser bundle retained a Node-only dependency');
}
await mkdir('dist/assets', { recursive: true });
await writeFile('dist/assets/app.js', script);
await copyFile('index.html', 'dist/index.html');
await copyFile('style.css', 'dist/assets/style.css');
await writeFile('dist/build.json', JSON.stringify({ inputs: Object.keys(result.metafile.inputs).sort() }, null, 2));
console.log('Built browser client; Node-only dependencies excluded.');
