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

test('paired Web shows quotas and resumes the exact paused work over the encrypted scheduler channel', { timeout: 120_000 }, async t => {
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
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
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
  await bridge.stop();
  bridge = startSchedulerBridge(connection, profile, keys, {
    schedulerRuntimeDir: path.join(root, 'budget-session'), planningMode: 'v2', quotaSources: {}, debounceMs: 5,
    stepRunner: run => {
      run.beforeSend!();
      return { stop() {}, done: Promise.resolve({ kind: 'done' as const, text: '42', nativeSessionId: 'session',
        nativeTurnId: run.dispatchId, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: null }) };
    },
  });
  bridge.kernel.setMode('auto');
  const originSessionKey = await page.evaluate(() => sessionStorage.getItem('scheduler-origin')!);
  const limited = await bridge.kernel.create('6*7', undefined, [], { budget: 100, originSessionKey });
  await page.reload();
  await page.getByRole('button', { name: 'Increase and resume' }).click();
  await page.locator('#dispatch-rows p').filter({ hasText: /^42$/ }).first().waitFor();
  assert.equal(limited.status, 'done');
  assert.equal(limited.report?.text, '42');
  assert.equal(limited.report?.originSessionKey, originSessionKey);
  assert.equal(limited.budget, 10100);
  const received = await page.evaluate(() => new Promise<unknown[]>((resolve, reject) => {
    const request = indexedDB.open('scheduler-conversations');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const read = request.result.transaction('messages').objectStore('messages').getAll();
      read.onsuccess = () => { request.result.close(); resolve(read.result); };
    };
  }));
  assert.deepEqual(received, [limited.report]);
  const denied = await bridge.kernel.create('6*7', undefined, [], { budget: 100, originSessionKey });
  await page.locator('#scheduler-work-rows').getByRole('button', { name: 'Cancel task' }).click();
  for (let i = 0; i < 200 && denied.status !== 'cancelled'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(denied.status, 'cancelled');
  const tail = await bridge.kernel.create('6*7', undefined, [], { budget: 100, originSessionKey });
  for (let i = 0; i < 101; i++) await bridge.kernel.create('6*7', undefined, [], { budget: 100, originSessionKey });
  const picker = page.getByLabel('Task ID', { exact: true });
  await page.locator('nav[aria-label="Task pages"] p').filter({ hasText: /of 104$/ }).waitFor();
  await picker.selectOption(tail.id);
  await page.getByRole('button', { name: 'Inspect task' }).click();
  await page.getByRole('button', { name: 'Back to tasks' }).waitFor();
  await page.getByRole('button', { name: 'Increase and resume' }).click();
  for (let i = 0; i < 250 && tail.status !== 'done'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(tail.status, 'done');
  assert.equal(tail.budget, 10100);
  assert.equal(tail.report?.text, '42');
  await page.getByRole('button', { name: 'Back to tasks' }).click();
  const unread = await bridge.kernel.create('写入 notes.txt 内容为 ' + '正文'.repeat(5000), undefined, [], { originSessionKey });
  const approval = page.locator('#dispatch-rows .dispatch-approval').filter({ hasText: 'Expand the file scope' });
  await approval.getByRole('button', { name: 'Read next page' }).waitFor();
  assert.equal(await approval.getByRole('button', { name: 'Approve step' }).isDisabled(), true);
  await approval.getByRole('button', { name: 'Deny and cancel task' }).click();
  for (let i = 0; i < 200 && unread.status !== 'cancelled'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(unread.status, 'cancelled');
  await page.close();
  await bridge.stop();
  bridge = startSchedulerBridge(connection, profile, keys, {
    schedulerRuntimeDir: path.join(root, 'create-retry'), planningMode: 'v2', quotaSources: {}, debounceMs: 5,
    stepRunner: run => {
      run.beforeSend!();
      let stop!: () => void;
      const done = new Promise<{ kind: 'error'; text: string }>(resolve => {
        stop = () => resolve({ kind: 'error', text: 'cancelled' });
      });
      return { stop, done };
    },
  });
  const retryKernel = bridge.kernel;
  retryKernel.setMode('auto');
  const retryPage = await context.newPage();
  let dropped = false;
  let interruptFollowUp = false;
  let interrupted = false;
  const draft = '先确认再修改 a.ts';
  await retryPage.routeWebSocket('**/*', socket => {
    const remote = socket.connectToServer();
    socket.onMessage(data => {
      if (interruptFollowUp) {
        interruptFollowUp = false;
        interrupted = true;
        void socket.close({ code: 1011, reason: 'follow-up interrupted' });
        void remote.close();
        return;
      }
      remote.send(data);
    });
    remote.onMessage(data => {
      if (!dropped && [...retryKernel.works.values()].some(work => work.text === draft)) {
        dropped = true;
        void socket.close({ code: 1011, reason: 'lost receipt' });
        void remote.close();
        return;
      }
      socket.send(data);
    });
  });
  await retryPage.goto(origin + '/#pair=' + Buffer.from(JSON.stringify(pairing)).toString('base64url'));
  const createText = retryPage.locator('#dispatch-text');
  const createButton = retryPage.locator('#dispatch-send:enabled');
  await createButton.waitFor();
  await createText.fill(draft);
  await createButton.click();
  const waiting = retryPage.locator('.dispatch-card[data-status="waiting_you"]');
  await waiting.getByRole('button', { name: 'Follow up' }).waitFor();
  assert.equal(dropped, true);
  assert.equal(await createText.inputValue(), draft);
  const originalRequest = await retryPage.evaluate(() => Object.keys(sessionStorage)
    .find(key => key.startsWith('scheduler-pending-create:')));
  assert.ok(originalRequest);
  const beforeReload = await retryPage.evaluate(key => sessionStorage.getItem(key), originalRequest);
  await retryPage.reload();
  await createButton.waitFor();
  assert.equal(await retryPage.evaluate(key => sessionStorage.getItem(key), originalRequest), beforeReload);
  assert.equal(await createText.inputValue(), draft);
  await retryPage.locator('#scheduler-status').filter({ hasText: 'Unconfirmed task' }).waitFor();
  await createButton.click();
  await retryPage.waitForFunction(() => (document.querySelector('#dispatch-text') as HTMLTextAreaElement).value === '');
  assert.equal(retryKernel.works.size, 1);
  assert.equal(await retryPage.evaluate(key => sessionStorage.getItem(key), originalRequest), null);
  const created = [...retryKernel.works.values()][0]!;
  const matter = created.executionPlan!.matterId;
  await waiting.getByRole('button', { name: 'Follow up' }).click();
  await waiting.getByLabel('Follow-up').fill('现在只修改 b.ts');
  interruptFollowUp = true;
  await waiting.getByRole('button', { name: 'Send', exact: true }).click();
  await retryPage.locator('.dispatch-reply button:enabled').waitFor();
  assert.equal(interrupted, true);
  assert.equal(created.executionPlan!.matterRevision, 1);
  assert.equal(await waiting.getByLabel('Follow-up').inputValue(), '现在只修改 b.ts');
  await waiting.getByRole('button', { name: 'Send', exact: true }).click();
  await waiting.getByText('Current scope · b.ts', { exact: true }).waitFor();
  assert.equal(created.executionPlan!.matterId, matter);
  assert.equal(created.executionPlan!.matterRevision, 2);
  assert.deepEqual(created.executionPlan!.steps.filter(step => step.requiredForAcceptance).map(step => step.touchScope), [['b.ts']]);
  await waiting.getByRole('button', { name: 'Follow up' }).click();
  await waiting.getByLabel('Follow-up').fill('只修改 stale.ts');
  const followInput = waiting.getByLabel('Follow-up');
  await followInput.focus();
  const oldInput = await followInput.elementHandle();
  assert.ok(oldInput);
  retryKernel.setMode('confirm');
  await retryPage.waitForFunction(input => !input.isConnected, oldInput);
  assert.equal(await followInput.inputValue(), '只修改 stale.ts');
  assert.equal(await followInput.evaluate(input => input === document.activeElement), true);
  assert.equal(retryKernel.followUp(created.id, '这次只修改 c.ts'), true);
  await waiting.getByText('Current scope · c.ts', { exact: true }).waitFor();
  await waiting.getByText(/Task revised/).waitFor();
  assert.equal(await followInput.inputValue(), '只修改 stale.ts');
  assert.equal(await waiting.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
  await followInput.press('Enter');
  assert.equal(created.executionPlan!.matterRevision, 3);
  assert.deepEqual(created.executionPlan!.steps.filter(step => step.requiredForAcceptance).map(step => step.touchScope), [['c.ts']]);
  await followInput.fill('本轮只改 d.ts');
  await waiting.getByRole('button', { name: 'Send', exact: true }).click();
  await waiting.getByText('Current scope · d.ts', { exact: true }).waitFor();
  assert.equal(created.executionPlan!.matterRevision, 4);
  await waiting.getByRole('button', { name: 'Deny and cancel task' }).click();
  retryKernel.setMode('auto');
  await createText.fill('计算 7+8');
  await createButton.click();
  const running = retryPage.locator('.dispatch-card[data-status="running"]');
  await running.getByRole('button', { name: 'Follow up' }).waitFor();
  assert.equal(retryKernel.works.size, 2);
  await retryPage.close();
  await bridge.stop();
  const reportText = '长'.repeat(410000) + 'end';
  assert.ok(Buffer.byteLength(reportText) > 1200000);
  bridge = startSchedulerBridge(connection, profile, keys, {
    schedulerRuntimeDir: path.join(root, 'long-reports'), planningMode: 'v2', quotaSources: {}, debounceMs: 5,
    verifyDelivery: (_, text) => text === reportText,
    stepRunner: run => {
      run.beforeSend!();
      return { stop() {}, done: Promise.resolve({ kind: 'done' as const, text: reportText, nativeSessionId: 'long',
        nativeTurnId: run.dispatchId, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: null }) };
    },
  });
  bridge.kernel.setMode('auto');
  const long = await bridge.kernel.create('整理长报告', undefined, [], { originSessionKey });
  for (let i = 0; i < 500 && long.error !== 'report_pending'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(long.error, 'report_pending');
  const reopened = await context.newPage();
  let cancelOnChunk: (() => void) | undefined;
  await reopened.routeWebSocket('**/*', socket => {
    const remote = socket.connectToServer();
    remote.onMessage(data => {
      if (cancelOnChunk && Buffer.byteLength(data) > 200000) {
        const cancel = cancelOnChunk;
        cancelOnChunk = undefined;
        socket.send(data);
        cancel();
        return;
      }
      socket.send(data);
    });
  });
  reopened.on('pageerror', error => browserErrors.push(error.message));
  await reopened.goto(origin + '/#pair=' + Buffer.from(JSON.stringify(pairing)).toString('base64url'));
  await reopened.locator('#refresh-quotas:enabled').waitFor();
  assert.notEqual(await reopened.evaluate(() => sessionStorage.getItem('scheduler-origin')), originSessionKey);
  await reopened.getByRole('button', { name: 'Check report delivery' }).click();
  for (let i = 0; i < 500 && long.status !== 'done'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(long.status, 'done');
  assert.equal(long.report?.text, reportText);
  assert.equal(await bridge.kernel.recheckReport(long.id), true);
  const messages = () => reopened.evaluate(() => new Promise<Array<{ reportId: string; text: string }>>((resolve, reject) => {
    const open = indexedDB.open('scheduler-conversations');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const read = open.result.transaction('messages').objectStore('messages').getAll();
      read.onsuccess = () => { open.result.close(); resolve(read.result); };
    };
  }));
  assert.deepEqual((await messages()).filter(m => m.reportId === long.report?.reportId), [long.report]);

  // Populate the directory with short historical fixtures, leaving the actual delivery as the oldest row.
  for (let i = 1; i < 100; i++) {
    const id = 'history-' + i;
    bridge.kernel.works.set(id, { ...limited, id, createdAt: long.createdAt + i, executionPlan: undefined, report: undefined });
  }
  await reopened.reload();
  await reopened.locator('nav[aria-label="Task pages"] p').filter({ hasText: /of 100$/ }).waitFor();
  await reopened.getByLabel('Task ID', { exact: true }).selectOption(long.id);
  await reopened.getByRole('button', { name: 'Inspect task' }).click();
  await reopened.getByRole('button', { name: 'Back to tasks' }).waitFor();
  await reopened.getByRole('button', { name: 'Follow up', exact: true }).waitFor();
  await reopened.getByRole('button', { name: 'Receive report' }).click();
  await reopened.getByRole('button', { name: 'Read next page' }).waitFor();
  const writing = bridge.kernel;
  const beforeCancel = (await messages()).length;
  const cancelled = await writing.create('整理另一份长报告', undefined, [], { originSessionKey });
  cancelOnChunk = () => writing.cancel(cancelled.id);
  for (let i = 0; i < 500 && cancelled.status !== 'cancelled'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.report, undefined);
  assert.equal((await messages()).length, beforeCancel);

  const beforeForeign = (await messages()).length;
  const foreign = await bridge.kernel.create('整理长报告', undefined, [], { originSessionKey: 'unowned-session' });
  for (let i = 0; i < 500 && foreign.error !== 'report_pending'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(foreign.error, 'report_pending');
  assert.equal((await messages()).length, beforeForeign);
  assert.equal((await messages()).length, beforeCancel);
  assert.deepEqual(browserErrors, []);
});
