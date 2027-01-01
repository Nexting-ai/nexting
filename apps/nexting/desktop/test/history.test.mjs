import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, rm, realpath, writeFile, symlink, link } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { CommunityHistory } from '../electron/community/history.mjs'

test('CLI history and paging only read sessions in the selected profile', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(),'records-')))
  t.after(() => rm(home,{force:true,recursive:true}))
  const root = resolve(import.meta.dirname,'../../../..')
  const history = new CommunityHistory({root,env:{HOME:home}})
  const project = join(home,'.claude/projects/-test')
  const codex = join(home,'.codex/sessions/2026/06/09')
  for (const dir of [project,codex]) await mkdir(dir,{recursive:true})
  const fixture = Array.from({length:4},(_,i) => JSON.stringify({
    type:'user',uuid:'turn-'+i,cwd:'/work',message:{role:'user',content:'Community QA '+i}
  })).join('\n')+'\n'
  await writeFile(join(project,'example.jsonl'),fixture)
  if (process.platform !== 'win32') {
    await writeFile(join(home,'unrelated'),fixture)
    await link(join(home,'unrelated'),join(project,'other.jsonl'))
    await symlink(join(home,'unrelated'),join(project,'alias.jsonl'))
    await symlink(project,join(home,'.claude/projects/-linked'))
  }
  const uuid = 'efe23712-3a6b-4df1-9d82-33d03209040e'
  await writeFile(join(codex,'rollout-2026-06-09-'+uuid+'.jsonl'),[
    {type:'session_meta',payload:{cwd:'/work',id:uuid}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Codex history'}]}}
  ].map(x=>JSON.stringify(x)).join('\n')+'\n')
  await assert.rejects(history.transcript({engine:'cc',sessionId:'example'}),/unlisted/)
  const list = await history.list()
  assert.deepEqual(list.map(x=>x.title).sort(),['Codex history','Community QA 0'])
  assert.equal((await history.transcript({engine:'codex',sessionId:uuid})).entries[0].text,'Codex history')
  const tail = await history.transcript({engine:'claude',sessionId:'example',tail:2})
  assert.equal(tail.hasEarlier,true)
  assert.equal(tail.entries[0].text,'Community QA 2')
  const page = await history.transcript({engine:'cc',sessionId:'example',fromIndex:0,limit:2})
  assert.equal(page.entries[1].text,'Community QA 1')
  await assert.rejects(history.transcript({engine:'cc',sessionId:'../unrelated'}),/invalid_history/)
})
