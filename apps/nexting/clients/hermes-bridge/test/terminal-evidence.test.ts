import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { providerFailed } from "../src/terminal-evidence.js";

test("a 200 Hermes reply is a failure only with matching fresh terminal metadata", async t => {
  const home = await mkdtemp(join(tmpdir(),"hermes-evidence-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const session = "api-1234567890abcdef";
  const dir = join(home,"sessions");
  await mkdir(dir);
  const save = (reason:string) => writeFile(join(dir,"request_dump_"+session+"_1.json"),
    JSON.stringify({timestamp:"today",session_id:session,reason,request:{text:"max_retries_exhausted"}}));
  await save("preflight");
  assert.equal(await providerFailed(session,0,home),false);
  await save("max_retries_exhausted");
  assert.equal(await providerFailed(session,0,home),true);
  assert.equal(await providerFailed("api-ffffffffffffffff",0,home),false);
  assert.equal(await providerFailed(session,Date.now()+10000,home),false);
});
