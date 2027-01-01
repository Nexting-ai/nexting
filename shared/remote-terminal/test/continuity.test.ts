import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
for (const name of ['test','boundaries','palette-links','limits']) test(`promoted P0 ${name}: continuation and boundaries`,()=>{
  const reportDir=fileURLToPath(new URL('../.cache/test-reports/',import.meta.url));mkdirSync(reportDir,{recursive:true});
  const result=spawnSync(process.execPath,[fileURLToPath(new URL(`./continuity/${name}.cjs`,import.meta.url))],{env:{...process.env,TERMINAL_TEST_REPORT_DIR:reportDir},encoding:'utf8',timeout:120000});
  assert.equal(result.status,0,result.stdout+result.stderr);assert.equal(result.error,undefined);
});
