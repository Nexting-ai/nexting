import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { mkdtemp,rm,readFile,realpath } from 'node:fs/promises'
import { join } from 'node:path'
import electron from 'electron'
import assert from 'node:assert/strict'

const dir = await realpath(await mkdtemp(join(tmpdir(),'community-check-')))
try {
  const env={...process.env, TMPDIR:dir,TMP:dir,TEMP:dir,HOME:dir,CFFIXED_USER_HOME:dir,
    npm_node_execpath:process.execPath}
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron,[join(import.meta.dirname,'smoke.mjs')],{env,stdio:'inherit',timeout:120000})
  const [code,signal] = await once(child,'exit')
  assert.equal(code,0,'Electron did not complete the UI checks '+(signal??code))
  assert.deepEqual(JSON.parse(await readFile(join(dir,'verified.json'),'utf8')),{passed:true,status:'closed'})
  console.log('Verified UI, shutdown and bridge cleanup.')
} finally {
  await rm(dir,{recursive:true,force:true,maxRetries:3})
}
