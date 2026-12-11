import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { generateDeviceKeyPair } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { memorySessionKeyPersistence, SessionKeyStore } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { configureSelfHostedEnvironment } from '../../../packages/bridge/cc-bridge/src/selfhost/config.js';
import { ByokStore } from '../../../packages/bridge/cc-bridge/src/scheduler/index.js';
import { createLocalQuotaSources } from '../../../packages/bridge/cc-bridge/src/scheduler-runners/index.js';
import { runWithManagedByok } from '../../../packages/bridge/cc-bridge/src/scheduler-runners/managed-byok.js';
import { startSchedulerBridge } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-bridge.js';
import { SCHEDULER_ENGINES } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js';
import { createAgentControlService } from '../../../packages/relay/src/server.js';
import { initializeState } from '../../../packages/relay/src/state.js';

test('paired Web shows quotas and resumes the exact paused work over the encrypted scheduler channel', { timeout: 45_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nac-web-scheduler-'));
  const project = path.join(root, 'project');
  const profile = path.join(root, 'profile');
  const summary = path.join(project, 'summary.txt');
  const billingProject = path.join(project, 'billing');
  const savedEnv = { ...process.env };
  let browser: Browser | undefined;
  let service: Awaited<ReturnType<typeof createAgentControlService>> | undefined;
  let bridge: ReturnType<typeof startSchedulerBridge> | undefined;
  t.after(async () => {
    await browser?.close();
    await bridge?.stop();
    await service?.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(billingProject, { recursive: true });
  await mkdir(profile, { mode: 0o700 });
  await writeFile(summary, 'Original result\n');
  const directory = path.join(root, 'service');
  const owner = await initializeState(directory, 'http://127.0.0.1:0', ['scheduler']);
  const staticDirectory = fileURLToPath(new URL('../dist/', import.meta.url));
  assert.ok(existsSync(path.join(staticDirectory, 'index.html')), 'Build the Web package first');
  service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl, staticDirectory });
  const origin = await service.listen(0);
  const connection = { ...owner.bridges.scheduler, engine: 'scheduler' as const, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} },
    { accountScope: null, engine: 'scheduler', persistence: memorySessionKeyPersistence() });
  const now = Date.now();
  let reviewerAvailable = false;
  let quotaReads = 0;
  const runs: string[] = [];
  const billingWrites: string[] = [];
  const firstKey = 'fixture-web-byok-key-first';
  const nextKey = 'fixture-web-byok-key-rotated';
  const keychain = new Map<string, string>();
  const byok = new ByokStore({ directory: path.join(root, 'byok'), vault: {
    available: true, read: id => keychain.get(id) ?? null,
    write: (id, value) => { keychain.set(id, value); },
    remove: id => { keychain.delete(id); },
  } });
  byok.set('deepseek/test-account', firstKey);
  byok.set('deepseek/task-replacement', nextKey);
  byok.bind('dsh', 'deepseek/test-account', 'deepseek-chat');
  const local = createLocalQuotaSources({ byok, home: root, cwd: project, env: {}, now: () => now,
    fetchImpl: (async (url: string, init: { headers: Record<string, string> }) => {
      assert.equal(url, 'https://api.deepseek.com/user/balance');
      quotaReads++;
      const matched = init.headers.Authorization === 'Bearer ' + firstKey;
      assert.equal(matched || init.headers.Authorization === 'Bearer ' + nextKey, true);
      return Response.json({ balance_infos: [{ currency: 'CNY', total_balance: matched ? '0.00' : '1.25' }] });
    }) as never,
  });
  bridge = startSchedulerBridge(connection, profile, keys, {
    byok, now: () => now, debounceMs: 5, allowedRoots: [project],
    quotaSources: {
      cc: async () => ({ engine: 'cc', sourceAt: now, observedAt: now, windows: [{ id: 'month', label: 'Monthly', usedPercent: reviewerAvailable ? 50 : 100, resetsAt: now + 28_800_000, lengthMinutes: 43_200 }] }),
      codex: async () => ({ engine: 'codex', plan: 'Plus', sourceAt: now, observedAt: now, windows: [{ id: 'five_hour', label: '5 hours', usedPercent: 25, resetsAt: now + 3_600_000, lengthMinutes: 300 }] }),
      dsh: local.dsh,
      opencode: async () => ({ engine: 'opencode', sourceAt: null, observedAt: now, windows: [], error: 'account_ambiguous' }),
    },
    runnerFactory: deps => (options, onEvent) => runWithManagedByok(deps.byok!, options, onEvent, (resolved, _emit, managed) => {
      const done = (async () => {
        let text = '';
        let usage = null;
        if (!resolved.readOnly && resolved.engine === 'dsh') {
          const isFirst = resolved.prompt.includes('这一步：Write first billing artifact\n');
          assert.equal(managed?.env.DEEPSEEK_API_KEY, isFirst ? firstKey : nextKey);
          assert.equal(resolved.model, isFirst ? 'deepseek-chat' : 'deepseek-reasoner');
          const artifact = isFirst ? 'first.txt' : 'second.txt';
          billingWrites.push(artifact);
          await writeFile(path.join(resolved.cwd, artifact), 'Completed once\n', { flag: 'wx' });
          if (isFirst) byok.bind('dsh', 'deepseek/task-replacement', 'deepseek-reasoner');
          text = '交回：写好';
          usage = { input: isFirst ? 70 : 90, cacheRead: 10, cacheWrite: 0, output: 20 };
        } else if (!resolved.readOnly) {
          runs.push('write:' + resolved.engine);
          text = '交回：写好';
        } else if (/写一张工单/.test(resolved.prompt)) {
          const billingTask = resolved.prompt.includes('prepare billing recovery');
          const steps = billingTask
            ? [
                { act: 'Write first billing artifact', kind: 'write', size: 'S', brief: 'b', inputs: [], acceptance: 'a' },
                { act: 'Write second billing artifact', kind: 'write', size: 'S', brief: 'b', inputs: [0], acceptance: 'a' },
              ]
            : [{ act: '写', kind: 'write', size: 'S', brief: 'b', inputs: [], acceptance: 'a' }];
          text = JSON.stringify({ title: billingTask ? 'Billing recovery work' : 'Queued browser review', steps });
        } else if (/你是检查员/.test(resolved.prompt)) {
          runs.push('review:' + resolved.engine);
          text = '结论：通过';
        }
        return { kind: 'done' as const, text, usage, costUsd: null };
      })();
      return { done, stop() {} };
    }),
  });
  await bridge.tide.refreshAll(true);
  bridge.kernel.setPrefs({ order: ['codex', 'cc'], off: SCHEDULER_ENGINES.filter(engine => engine !== 'codex' && engine !== 'cc') });
  bridge.kernel.setMode('auto');
  const work = await bridge.kernel.create('写总结并独立审查', project);

  const bundled = chromium.executablePath();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    || (existsSync(bundled) ? bundled : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const browserErrors: string[] = [];
  const frames: string[] = [];
  page.on('websocket', socket => {
    socket.on('framesent', frame => frames.push(String(frame.payload)));
    socket.on('framereceived', frame => frames.push(String(frame.payload)));
  });
  page.on('pageerror', error => browserErrors.push(error.message));
  const pairing = { ...owner.web, serverUrl: origin };
  await page.goto(origin + '/#pair=' + Buffer.from(JSON.stringify(pairing)).toString('base64url'));
  await page.locator('#refresh-quotas:enabled').waitFor({ timeout: 10_000 });
  await page.getByText('5 hours · 75% remaining').waitFor();
  await page.getByText('CNY 0.00', { exact: true }).waitFor();
  await page.getByText('Account needs confirmation').waitFor();
  const before = quotaReads;
  await page.locator('#refresh-quotas').click();
  await page.locator('#refresh-quotas:enabled').waitFor();
  assert.ok(quotaReads > before);
  await page.getByText('Choose agents to display').click();
  await page.getByRole('checkbox', { name: 'OpenCode' }).uncheck();
  assert.equal(await page.locator('#quota-rows h4').count(), 7);
  await page.reload();
  await page.getByText('CNY 0.00', { exact: true }).waitFor();
  assert.equal(await page.locator('#quota-rows h4').count(), 7);
  const review = page.getByRole('button', { name: 'Check reviewer again' });
  await review.waitFor();
  assert.equal(work.status, 'queued');
  await page.locator('#review-rows').getByText('Queued browser review').waitFor();
  await page.getByText(/^Next check /).waitFor();
  reviewerAvailable = true;
  await review.click();
  await review.waitFor({ state: 'hidden' });
  assert.equal(work.status, 'done');
  assert.deepEqual(runs, ['write:codex', 'review:cc']);
  assert.equal(await readFile(summary, 'utf8'), 'Original result\n');
  await page.getByText('DeepSeek · test-account · BYOK', { exact: true }).waitFor();
  bridge.kernel.setPrefs({ order: ['dsh', 'codex', 'cc'], off: SCHEDULER_ENGINES.filter(engine => !['dsh', 'codex', 'cc'].includes(engine)) });
  const billingWork = await bridge.kernel.create('prepare billing recovery', billingProject, ['dsh']);
  const card = page.locator('#scheduler-work-rows article').filter({ hasText: 'Billing recovery work' });
  const confirm = card.getByRole('button', { name: 'Confirm billing and resume' });
  await confirm.waitFor();
  await card.getByText('Paused for billing', { exact: true }).waitFor();
  await card.getByText(/Write second billing artifact/).waitFor();
  await card.getByText(/Saved billing account .* test-account .* deepseek-chat/).waitFor();
  await card.getByText(/Use for remaining work .* task-replacement .* deepseek-reasoner/).waitFor();
  assert.deepEqual(billingWrites, ['first.txt']);
  const firstStep = billingWork.steps[0].id;
  const secondStep = billingWork.steps[1].id;
  assert.equal(billingWork.steps[0].status, 'done');
  assert.equal(billingWork.steps[1].status, 'failed');

  await confirm.click();
  await card.getByText('Completed', { exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(billingWork.steps[0].id, firstStep);
  assert.equal(billingWork.steps[1].id, secondStep);
  assert.deepEqual(billingWrites, ['first.txt', 'second.txt']);
  assert.equal(billingWork.used, 202);
  assert.equal(await readFile(path.join(billingProject, 'first.txt'), 'utf8'), 'Completed once\n');
  assert.equal(await readFile(path.join(billingProject, 'second.txt'), 'utf8'), 'Completed once\n');

  await page.getByText('CNY 1.25', { exact: true }).waitFor();
  assert.equal(await page.getByText('CNY 0.00', { exact: true }).count(), 0);
  byok.remove('deepseek/task-replacement');
  await page.getByText('API key missing on the computer', { exact: true }).waitFor();
  assert.equal(await page.getByText('CNY 1.25', { exact: true }).count(), 0);
  const journal = await readFile(path.join(profile, 'scheduler', 'ledger.jsonl'), 'utf8');
  const receipts = journal.trim().split('\n').map(line => JSON.parse(line)).filter(entry =>
    entry.type === 'budget.receipt' && entry.taskId === billingWork.id && entry.category === 'execution');
  assert.deepEqual(receipts.map(entry => [entry.stepId, entry.billing.name, entry.billing.model, entry.tokens, entry.usage.cacheRead]), [
    [firstStep, 'test-account', 'deepseek-chat', 91, 10],
    [secondStep, 'task-replacement', 'deepseek-reasoner', 111, 10],
  ]);
  const content = await page.content();
  for (const receipt of receipts) assert.equal(content.includes(receipt.billing.scope), false);
  const observed = frames.join('\n') + content + journal;
  for (const marker of [firstKey, nextKey]) {
    assert.equal(observed.includes(marker) || observed.includes(Buffer.from(marker).toString('base64')), false);
  }
  assert.deepEqual(browserErrors, []);
});
