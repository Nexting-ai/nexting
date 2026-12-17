import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { createRealBenchAdapter } from "../../src/bench/real-adapter.js";
import { createEngineStreamUsage } from "../../src/usage/stream.js";

import { offlineSessions } from "./offline-sessions.js";
offlineSessions();
const cli = vi.hoisted(() => ({ rollout: "", records: [] as object[] }));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  execFileSync: () => "",
  spawn() {
    const child = Object.assign(new EventEmitter(), {stdout:new PassThrough(),stderr:new PassThrough()});
    queueMicrotask(() => {
      child.emit("spawn");
      for (const record of cli.records) child.stdout.write(JSON.stringify(record)+"\n");
      child.emit("close",0,null);
    });
    return child;
  },
}));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {...fs,default:{...fs,
    existsSync:(file:string) => file === "/memory" || (file === "/memory/sessions" && !!cli.rollout),
    readdirSync:() => [{name:"target.jsonl",isFile:() => true}],
    statSync:() => ({size:cli.rollout.length}),readFileSync:() => Buffer.from(cli.rollout),
  }};
});
vi.mock("../../src/usage/index.js", async original => {
  const usage = await original<typeof import("../../src/usage/index.js")>();
  return {...usage,readCodexRolloutUsage:async () => usage.parseCodexRolloutUsage(cli.rollout)};
});
vi.mock("../../src/native/index.js", () => ({readNativeSession:async () => ({}), readNativeSessionCard:async () => null}));

const counts = (input_tokens:number,output_tokens:number,cached_input_tokens=0,cache_write_input_tokens=0) =>
  ({input_tokens,output_tokens,cached_input_tokens,cache_write_input_tokens});
const sample = (total_token_usage:object,last_token_usage?:object) =>
  JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage,last_token_usage}}})+"\n";
const started = (thread_id:string) => ({type:"thread.started",thread_id});
const completed = (usage:object) => ({type:"turn.completed",usage});

function session(brief:boolean) {
  cli.rollout = "";
  const adapter = createRealBenchAdapter({engines:["codex"],computerId:"test",codexHome:"/memory",testRegistryPath:null});
  return async (prompt:string, events:object[], append = "", fresh = false, replace = false) => {
    // Rollout writes happen between the pre-read and the post-read.
    cli.records = [started("target"), ...events, {type:"item.completed",item:{type:"agent_message",text:"reply"}}];
    const workspaceDir = "/memory";
    const input = {mode:"next",task:{id:prompt,prompt,workspaceDir},taskId:prompt,workspaceDir,
      dispatchId:prompt,sessionId:"target",engine:"codex",computerId:"test",prompt,
      action:fresh ? "open_new" : "resume_hot",decoratedPrompt:prompt} as const;
    if (brief && !fresh) {
      const result = adapter.generateTurnEndBrief!(input);
      cli.rollout = replace ? append : cli.rollout + append;
      return result;
    }
    const delivered = adapter.deliver({...input,sessionId:fresh ? null : "target"});
    cli.rollout = replace ? append : cli.rollout + append;
    expect((await delivered).status).toBe("delivered");
    return adapter.execute(input);
  };
}

for (const brief of [false,true]) {
  test.each([true,false])("cold history reset does not displace stream, brief="+brief+", verified=%s",async verified => {
    const turn = session(brief);
    const history = sample(counts(2000,200))+sample(counts(500,50),verified ? counts(50,5) : undefined)+sample(counts(1000,100));
    expect(await turn("resume",[completed(counts(1100,120))],history)).toMatchObject({usage:null,usageIncomplete:true});
    const next = await turn("next",[completed(counts(1300,140))],sample(counts(1300,140)));
    expect(next?.usage).toMatchObject({input:200,output:20});
    expect(next?.vendorTokens).toBeUndefined();
  });

  test("cold resume keeps complete counters before a partial tail, brief="+brief,async () => {
    const turn = session(brief);
    expect(await turn("first",[completed(counts(1200,130)),completed({})])).toMatchObject({usage:null,usageIncomplete:true});
    expect((await turn("next",[completed(counts(1300,140))]))?.usage).toMatchObject({input:100,output:10});
  });

  test("omitted caches retain the last explicit values, brief="+brief,async () => {
    const turn = session(brief);
    await turn("initial",[completed(counts(1000,100,300,50))],"",true);
    const gap = await turn("gap",[completed({input_tokens:1100,output_tokens:120})]);
    expect(gap).toMatchObject({usage:{input:100,output:20,cacheRead:0,cacheWrite:0},usageIncomplete:true});
    expect(gap?.vendorTokens).toBeUndefined();
    expect((await turn("next",[completed(counts(1300,140,300,50))]))?.usage)
      .toEqual({input:200,output:20,cacheRead:0,cacheWrite:0});
  });

  test("conflicting thread identities invalidate the whole run, brief="+brief,async () => {
    const turn = session(brief);
    await turn("initial",[completed(counts(1100,120))],"",true);
    const gap = await turn("gap",[started("other"),completed(counts(9000,900)),started("target")]);
    expect(gap).toMatchObject({usage:null,usageIncomplete:true,...(brief ? {briefText:null} : {hasReply:false,outcome:"success"})});
    expect(gap?.vendorTokens).toBeUndefined();
    expect((await turn("next",[completed(counts(1300,140))]))?.usage).toMatchObject({input:200,output:20});
  });

  test.each([
    {stage:"lag",stream:[counts(1150,130)],file:counts(1050,110),input:50,output:10},
    {stage:"mixed",stream:[counts(1150,122)],file:counts(1050,125),input:50,output:5},
    {stage:"partial rollout",stream:[],file:{output_tokens:130},input:0,output:10},
    {stage:"partial tail",stream:[counts(1200,130),{output_tokens:135}],file:null,input:100,output:15},
    {stage:"empty tail",stream:[counts(1200,130),{}],file:null,input:100,output:10},
  ])("preserves reported growth across $stage, brief="+brief,async ({stream,file,input,output}) => {
    const turn = session(brief);
    await turn("initial",[completed(counts(1100,120))],sample(counts(1000,100)),true);
    const gap = await turn("gap",stream.map(completed),file ? sample(file) : "");
    expect(gap).toMatchObject({usage:{input,output},usageIncomplete:true});
    expect(gap?.vendorTokens).toBeUndefined();
    const next = await turn("next",[completed(counts(1300,140))],sample(counts(1300,140)));
    expect(next?.usage).toMatchObject({input:200-input,output:20-output});
  });
}

test("explicit rollback isolates partial stream samples from earlier counters", () => {
  const stream = createEngineStreamUsage("codex");
  stream.observe(completed(counts(1000,100,300,20)));
  stream.observe(completed({input_tokens:20}));
  stream.observe(completed({output_tokens:5}));
  expect(stream.result()).toMatchObject({counterRollback:true,usageIncomplete:true,
    usage:{input:20,cacheRead:0,cacheWrite:0,output:5}});
});

for (const brief of [false, true]) {
  test.each(["before", "after"])("late historical reset appears %s the turn, brief=" + brief, async stage => {
    const turn = session(brief);
    await turn("resume", [completed(counts(1100, 120))]);
    const history = sample(counts(2000, 200)) + sample(counts(500, 50), counts(50, 5)) + sample(counts(1000, 100));
    if (stage === "before") cli.rollout = history;
    const next = await turn("next", [completed(counts(1300, 140))],
      (stage === "after" ? history : "") + sample(counts(1300, 140)));
    expect(next?.usage).toMatchObject({ input: 200, output: 20 });
    expect(next?.vendorTokens).toBeUndefined();
    expect((await turn("last", [completed(counts(1400, 150))]))?.usage).toMatchObject({ input: 100, output: 10 });
  });

  test("cold partial rollout adds known progress, brief=" + brief, async () => {
    const turn = session(brief);
    expect(await turn("resume", [completed(counts(1100, 120))], sample({ input_tokens: 1200 })))
      .toMatchObject({ usage: null, usageIncomplete: true });
    const next = await turn("next", [completed(counts(1300, 140))]);
    expect(next?.usage).toMatchObject({ input: 100, output: 20 });
    expect(next?.vendorTokens).toBeUndefined();
  });

  test("same-size rollout rewrite advances known counters, brief=" + brief, async () => {
    const turn = session(brief);
    await turn("initial", [completed(counts(1100, 120))], sample(counts(1100, 120)), true);
    const next = await turn("next", [completed(counts(1150, 130))], sample(counts(1150, 135)), false, true);
    expect(next).toMatchObject({ usage: { input: 50, output: 15 }, usageIncomplete: true });
    expect(next?.vendorTokens).toBeUndefined();
    expect((await turn("last", [completed(counts(1300, 140))]))?.usage).toMatchObject({ input: 150, output: 5 });
  });
}

for (const brief of [false, true]) {
  test.each([true, false])("partial preread does not date historical resets, brief=" + brief + ", verified=%s", async verified => {
    const turn = session(brief);
    await turn("cold", [completed(counts(1100, 120))]);
    cli.rollout = sample({ input_tokens: 1000 });
    const history = sample(counts(2000, 200)) + sample(counts(500, 50), verified ? counts(50, 5) : undefined)
      + sample(counts(1000, 100));
    const current = await turn("current", [completed(counts(1300, 140))], history, false, true);
    expect(current).toMatchObject({ usage: { input: 200, output: 20 }, usageIncomplete: true });
    expect(current?.vendorTokens).toBeUndefined();
    const next = await turn("next", [completed(counts(1400, 150))], sample(counts(1400, 150)));
    expect(next?.usage).toMatchObject({ input: 100, output: 10 });
    expect(next?.vendorTokens).toBeUndefined();
  });

  for (const [key, value, expected] of [
    ["input_tokens", 1200, { input: 100, output: 20 }],
    ["output_tokens", 135, { input: 200, output: 5 }],
  ] as const) {
    test("cold partial stream merges " + key + " with rollout, brief=" + brief, async () => {
      const turn = session(brief);
      const cold = await turn("cold", [completed({ [key]: value })], sample(counts(1100, 120)));
      expect(cold).toMatchObject({ usage: null, usageIncomplete: true });
      const next = await turn("next", [completed(counts(1300, 140))], sample(counts(1300, 140)));
      expect(next?.usage).toMatchObject(expected);
      expect(next?.vendorTokens).toBeUndefined();
    });

    test("partial preread advances only " + key + ", brief=" + brief, async () => {
      const turn = session(brief);
      await turn("cold", [completed(counts(1100, 120))]);
      cli.rollout = sample({ [key]: value });
      const next = await turn("next", [completed(counts(1300, 140))]);
      expect(next?.usage).toMatchObject(expected);
      expect(next?.vendorTokens).toBeUndefined();
    });

    test("partial rewrite preserves " + key + " without resetting omitted counters, brief=" + brief, async () => {
      const turn = session(brief);
      await turn("initial", [completed(counts(1100, 120))], sample(counts(1100, 120)), true);
      const gap = await turn("gap", [completed(counts(1150, 130))], sample({ [key]: value }), false, true);
      const input = key === "input_tokens" ? 100 : 50;
      const output = key === "output_tokens" ? 15 : 10;
      expect(gap).toMatchObject({ usage: { input, output }, usageIncomplete: true });
      expect(gap?.vendorTokens).toBeUndefined();
      expect((await turn("next", [completed(counts(1300, 140))]))?.usage)
        .toMatchObject({ input: 200 - input, output: 20 - output });
    });
  }
}

for (const brief of [false, true]) {
  test.each([
    { prior: { input_tokens: 1200 }, stream: { output_tokens: 125 }, expected: { input: 100, output: 15 } },
    { prior: { output_tokens: 135 }, stream: { input_tokens: 1150 }, expected: { input: 150, output: 5 } },
    { prior: { input_tokens: 1200, cached_input_tokens: 200 }, stream: { output_tokens: 125 },
      expected: { input: 100, cacheRead: 0, output: 15 } },
  ])("cold three-way merge $prior, brief=" + brief, async ({ prior, stream, expected }) => {
    const turn = session(brief);
    cli.rollout = sample(prior);
    const cold = await turn("cold", [completed(stream)], sample(counts(1100, 125)), false, true);
    expect(cold).toMatchObject({ usage: null, usageIncomplete: true });
    const next = counts(1300, 140, prior.cached_input_tokens ?? 0);
    const result = await turn("next", [completed(next)], sample(next));
    expect(result?.usage).toMatchObject(expected);
    expect(result?.vendorTokens).toBeUndefined();
  });

  test.each([
    { stream: counts(650, 65), expected: { input: 50, output: 5 } },
    { stream: counts(650, 55), expected: { input: 50, output: 10 } },
    { stream: counts(580, 65), expected: { input: 100, output: 5 } },
  ])("verified reset preserves leading stream $stream, brief=" + brief, async ({ stream, expected }) => {
    const turn = session(brief);
    await turn("initial", [completed(counts(1100, 120))], sample(counts(1100, 120)), true);
    const reset = await turn("reset", [completed(stream)],
      sample(counts(500, 50), counts(50, 5)) + sample(counts(600, 60)));
    const next = await turn("next", [completed(counts(700, 70))], sample(counts(700, 70)));
    expect(next?.usage).toMatchObject(expected);
    expect(next?.vendorTokens).toBeUndefined();
    expect(reset).toMatchObject({ usage: null, usageIncomplete: true });
    expect(reset?.vendorTokens).toBeUndefined();
  });
}

for (const brief of [false, true]) {
  for (const [field, start, peak, lag, expected] of [
    ["input_tokens", 1000, 1200, 1100, { input: 100, output: 30 }],
    ["output_tokens", 100, 130, 110, { input: 200, output: 10 }],
  ] as const) {
    test.each([false, true])("single-dimension cold " + field + ", brief=" + brief + ", repeat=%s", async repeat => {
      const turn = session(brief);
      cli.rollout = sample({ [field]: start });
      expect(await turn("cold", [completed({ [field]: peak })], sample({ [field]: lag }), false, true))
        .toMatchObject({ usage: null, usageIncomplete: true });
      if (repeat) expect(await turn("later", [completed({ [field]: lag })], sample({ [field]: lag })))
        .toMatchObject({ usage: null, usageIncomplete: true });
      cli.rollout = sample(counts(1100, 110));
      const next = await turn("next", [completed(counts(1300, 140))], sample(counts(1300, 140)));
      expect(next?.usage).toMatchObject(expected);
      expect(next?.vendorTokens).toBeUndefined();
      const aligned = await turn("aligned", [completed(counts(1350, 150))], sample(counts(1350, 150)));
      expect(aligned).toMatchObject({ usage: { input: 50, output: 10 }, vendorTokens: 60 });
    });
  }

  test.each([
    { stream: counts(650, 65), expected: { input: 50, output: 5 } },
    { stream: counts(650, 55), expected: { input: 50, output: 10 } },
    { stream: counts(580, 65), expected: { input: 100, output: 5 } },
  ])("reset after prior stream lead $stream, brief=" + brief, async ({ stream, expected }) => {
    const turn = session(brief);
    await turn("initial", [completed(counts(1100, 110))], sample(counts(1000, 100)), true);
    const reset = await turn("reset", [completed(stream)],
      sample(counts(500, 50), counts(50, 5)) + sample(counts(600, 60)));
    expect(reset).toMatchObject({ usage: null, usageIncomplete: true });
    expect(reset?.vendorTokens).toBeUndefined();
    const next = await turn("next", [completed(counts(700, 70))], sample(counts(700, 70)));
    expect(next?.usage).toMatchObject(expected);
    expect(next?.vendorTokens).toBeUndefined();
  });
}

for (const brief of [false, true]) {
  test("cold partial baseline survives a silent turn after pre-read completion, brief=" + brief, async () => {
    const turn = session(brief);
    await turn("cold", [completed({ input_tokens: 1200 })], sample({ input_tokens: 1100 }));
    cli.rollout = sample(counts(1100, 110));
    expect(await turn("silent", [])).toMatchObject({ usage: null, usageIncomplete: true });
    cli.rollout = "";
    const next = await turn("next", [completed(counts(1300, 140))]);
    expect(next?.usage).toMatchObject({ input: 100, output: 30 });
    expect(next?.vendorTokens).toBeUndefined();
  });
}

for (const brief of [false, true]) {
  test.each([
    { field: "input_tokens", peak: 1200, lag: 1150, expected: { input: 100, output: 25 } },
    { field: "output_tokens", peak: 130, lag: 120, expected: { input: 150, output: 10 } },
  ])("partial lag after cold completion keeps $field, brief=" + brief, async ({ field, peak, lag, expected }) => {
    const turn = session(brief);
    await turn("cold", [completed({ [field]: peak })], sample({ [field]: field === "input_tokens" ? 1100 : 110 }));
    cli.rollout = sample(counts(1100, 110));
    const partial = await turn("partial", [completed({ [field]: lag })], sample(counts(1150, 115)));
    expect(partial).toMatchObject({ usage: null, usageIncomplete: true });
    expect(partial?.vendorTokens).toBeUndefined();
    const next = await turn("next", [completed(counts(1300, 140))], sample(counts(1300, 140)));
    expect(next?.usage).toMatchObject(expected);
    expect(next?.vendorTokens).toBeUndefined();
  });

  test.each(["before", "during"])("history compaction %s turn keeps stream lead, brief=" + brief, async stage => {
    const turn = session(brief);
    await turn("initial", [completed(counts(1100, 110))], sample(counts(1100, 110)), true);
    await turn("reset", [completed(counts(650, 65))],
      sample(counts(500, 50), counts(50, 5)) + sample(counts(600, 60)));
    const compact = sample(counts(620, 62));
    if (stage === "before") cli.rollout = compact;
    const gap = await turn("gap", [completed(counts(700, 70))], compact, false, true);
    const next = await turn("next", [completed(counts(750, 75))], sample(counts(750, 75)));
    expect(next?.usage).toMatchObject({ input: 50, output: 5 });
    expect(next?.vendorTokens).toBeUndefined();
    expect(gap).toMatchObject({ usage: { input: 50, output: 5 }, usageIncomplete: true });
    expect(gap?.vendorTokens).toBeUndefined();
  });
}
