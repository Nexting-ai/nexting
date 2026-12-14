import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { build } from 'esbuild';
import { ENGINES, ENGINE_LABELS } from '../src/client.js';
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
  let autoRenew = true;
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
      codex: async () => ({
        engine: 'codex', plan: 'Plus', planSource: 'account', usageSource: 'provider', autoRenew,
        purchaseChannel: 'apple', subscriptionStatus: 'active', renewsAt: now + 86_400_000, sourceAt: now - 60_000, observedAt: now,
        windows: [
          { id: 'five_hour', label: '5 hours', usedPercent: 25, resetsAt: now + 3_600_000, lengthMinutes: 300 },
          { id: 'extra', label: 'Extra', usedPercent: 100, resetsAt: null, lengthMinutes: 0, displayOnly: true },
        ],
      }),
      hermes: async () => ({ engine: 'hermes', sourceAt: now, observedAt: now, windows: [], balances: [{ currency: 'USD', amount: '2.50' }] }),
      antigravity: async () => ({ engine: 'antigravity', sourceAt: null, observedAt: now, windows: [], error: 'quota_unsupported' }),
      openclaw: async () => ({ engine: 'openclaw', sourceAt: null, observedAt: now, windows: [], error: 'local_model_no_quota' }),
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
  bridge.kernel.setPrefs({ order: ['codex', 'cc', 'dsh'], off: SCHEDULER_ENGINES.filter(engine => !['codex', 'cc', 'dsh'].includes(engine)) });
  bridge.kernel.setMode('auto');
  const work = await bridge.kernel.create('写总结并独立审查', project, ['hermes']);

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
  assert.equal(await page.locator('#quota-rows h4').count(), 11);
  const codex = page.locator('#quota-rows article').filter({ has: page.getByRole('heading', { name: 'Codex', exact: true }) });
  await codex.getByText('Plan from account · Usage from provider').waitFor();
  await codex.getByText(/Subscription · Plus · Active · Purchased through App Store · Auto-renewal on · Renewal date/).waitFor();
  await codex.getByText(/For reference only/).waitFor();
  const reading = await codex.getByText(/^Last reading/).textContent();
  const check = await codex.getByText(/^Last check/).textContent();
  assert.notEqual(reading?.split(' · ')[1], check?.split(' · ')[1]);
  await page.getByText('USD 2.50').waitFor();
  await page.getByText('No quota reader for this provider').waitFor();
  await page.getByText('Local model with no provider quota').waitFor();
  assert.equal(await page.getByText(/Auto-renewal/).count(), 1);
  autoRenew = false;
  const before = quotaReads;
  await page.locator('#refresh-quotas').click();
  await page.locator('#refresh-quotas:enabled').waitFor();
  assert.ok(quotaReads > before);
  await codex.getByText(/Subscription · Plus · Active · Purchased through App Store · Auto-renewal off$/).waitFor();
  assert.equal(await codex.getByText(/Renewal date/).count(), 0);
  await page.getByText('Choose agents to display').click();
  await page.getByRole('checkbox', { name: 'OpenCode' }).uncheck();
  assert.equal(await page.locator('#quota-rows h4').count(), 10);
  await page.reload();
  await page.getByText('CNY 0.00', { exact: true }).waitFor();
  assert.equal(await page.locator('#quota-rows h4').count(), 10);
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
  const task = page.locator('.dispatch-card[data-work-id="' + work.id + '"]');
  await task.getByText('Executed by Codex', { exact: true }).waitFor();
  await task.getByText('Reviewed by Claude Code', { exact: true }).waitFor();
  await task.getByText('A fallback agent was dispatched · Preferred Hermes', { exact: true }).waitFor();
  assert.equal(await task.getByText(/Executed by (Hermes|Claude Code)/).count(), 0);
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

async function syntheticScheduler(t: TestContext) {
  // Isolate the panel clock from encrypted session deadlines and replay counters.
  const panel = await build({
    entryPoints: [fileURLToPath(new URL('../src/scheduler-panel.ts', import.meta.url))],
    platform: 'browser', write: false, bundle: true, format: 'iife', globalName: 'panel',
    plugins: [{ name: 'synthetic-scheduler', setup(builder) {
      builder.onResolve({ filter: /^\.\/client\.js$/ }, () => ({ path: 'fixture', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export const ENGINES = ${JSON.stringify(ENGINES)}, ENGINE_LABELS = ${JSON.stringify(ENGINE_LABELS)};
        window.sent = [];
        export class AgentClient {
          constructor(pair, channel, events) { this.events = events; window.peer = this; }
          start() {}
          stop() {}
          async send(frame) { window.sent.push(frame); }
        }` }));
    } }],
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    || (existsSync(chromium.executablePath()) ? chromium.executablePath() : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  await page.route('http://127.0.0.1/**', route => route.fulfill({
    contentType: 'text/html', body: html.replace(/<script[^>]*>.*?<\/script>/gs, '').replace(/<link[^>]*>/g, ''),
  }));
  await page.goto('http://127.0.0.1/');
  await page.addStyleTag({ content: await readFile(new URL('../style.css', import.meta.url), 'utf8') });
  await page.clock.install();
  await page.addScriptTag({ content: panel.outputFiles[0]!.text });
  await page.evaluate(`
    panel.mountSchedulerPanel().setPairing({ web: { bridges: { scheduler: 'fixture' } } });
    document.querySelector('#open-scheduler').click();
    window.ready = flag => { peer.canExecute = flag; peer.events.state('ready', ''); };
    window.snapshot = support => peer.events.frame({ type: 'scheduler_snapshot', revision: 1, snapshot: {
      version: 1, supportsUsageUpdates: support, prefs: { off: [] }, tide: [], works: [{
        id: 'w1', status: 'waiting_you', steps: [{ status: 'you', id: 's1', reason: 'budget', i: 0, act: 'budget' }]
      }]
    } });
    window.visibility = value => {
      Object.defineProperty(document, 'visibilityState', { value, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    ready(true); snapshot();
  `);
  return page;
}

test('each agent reports account, subscription and quota separately on narrow and wide screens', { timeout: 20_000 }, async t => {
  const page = await syntheticScheduler(t);
  const cards = page.locator('#quota-rows article');
  const card = (engine: typeof ENGINES[number]) => cards.filter({
    has: page.getByRole('heading', { name: ENGINE_LABELS[engine], exact: true }),
  });
  const snapshot = (rows: Record<string, unknown>[]) => page.evaluate(`
    peer.events.frame({ type: 'scheduler_snapshot', revision: 2, snapshot: {
      version: 1, prefs: { off: [] }, tide: ${JSON.stringify(rows.map(row => ({ windows: [], freshness: 'fresh', ...row })))}, works: []
    } });
  `);
  assert.match(await card('grok').innerText(), /Waiting for quota data/);
  await snapshot([
    { engine: 'grok', accountState: 'identified', identitySource: 'provider', accountRef: 'acct-00f9beef',
      subscriptionState: 'tier_only', planTier: 0, billingModel: 'unified', subscriptionIssue: 'rate_limited',
      windows: [{ label: '本周', remaining: 87 }], usageSource: 'provider' },
    { engine: 'antigravity', accountState: 'identified', identitySource: 'cli', accountRef: 'acct-12ab34cd',
      subscriptionState: 'plan_known', plan: 'Google AI Pro', planSource: 'cli', usageSource: 'cli',
      windows: [{ label: 'Model group · 5 小时', remaining: 97.2 }], displayOnly: true },
    { engine: 'cc', accountState: 'login_expired', subscriptionState: 'unknown', error: 'token_expired' },
    { engine: 'codex', accountState: 'identified', identitySource: 'cache', subscriptionState: 'status_only',
      subscriptionStatus: 'trialing', accountRef: 'acct-bad00000@example.test', error: 'network_error' },
    { engine: 'cursor', accountState: 'unverified', accountRef: 'acct-12345678', subscriptionState: 'billing_only', billingModel: 'legacy' },
    { engine: 'dsh', accountState: 'credential_only', billingModel: 'prepaid', subscriptionState: 'not_applicable',
      balances: [{ amount: '0.00', currency: 'USD' }] },
    { engine: 'opencode', accountState: 'ambiguous', subscriptionState: 'not_checked', error: 'account_ambiguous' },
    { engine: 'pi', accountState: 'local', subscriptionState: 'not_applicable', error: 'local_model_no_quota' },
    { engine: 'kimi', accountState: 'signed_out', subscriptionState: 'unknown', error: 'no_credentials' },
    { engine: 'openclaw', accountState: 'not_checked', subscriptionState: 'not_checked' },
    { engine: 'hermes', plan: 'Pro', freshness: 'stale', windows: [{ label: 'Week', remaining: 0 }] },
  ]);
  for (const label of ['Account', 'Subscription', 'Quota']) {
    assert.equal(await cards.locator('strong').filter({ hasText: new RegExp('^' + label + '$') }).count(), ENGINES.length);
  }
  const grok = await card('grok').innerText();
  assert.match(grok, /Account · Identified · acct-00f9beef · From provider/);
  assert.match(grok, /Subscription · Tier 0 · Plan name unavailable · Unified billing/);
  assert.match(grok, /Plan lookup rate limited/);
  assert.match(grok, /Weekly · 87% remaining/);
  assert.doesNotMatch(grok, /SuperGrok|Free|Active/);
  const antigravity = await card('antigravity').innerText();
  assert.match(antigravity, /Account · Identified · acct-12ab34cd · From CLI/);
  assert.match(antigravity, /Subscription · Google AI Pro/);
  assert.match(antigravity, /Plan from CLI · Usage from CLI/);
  assert.match(antigravity, /Model group · 5 hours · 97.2% remaining/);
  assert.equal(await card('antigravity').getByRole('progressbar', { name: 'Model group · 5 hours quota remaining' }).count(), 1);
  assert.match(antigravity, /For reference only/);
  assert.match(await card('cc').innerText(), /Account · Login expired/);
  assert.match(await card('cc').innerText(), /Subscription · Plan not reported/);
  assert.match(await card('cc').innerText(), /Quota · Sign in again on the computer/);
  assert.match(await card('codex').innerText(), /Account · Identified · From local cache/);
  assert.match(await card('codex').innerText(), /Subscription · Trial · Plan name unavailable/);
  assert.match(await card('cursor').innerText(), /Subscription · Legacy billing · Plan name unavailable/);
  assert.match(await card('dsh').innerText(), /Account · Credential found, identity unconfirmed/);
  assert.match(await card('dsh').innerText(), /Subscription · Not applicable · Prepaid billing/);
  assert.match(await card('dsh').innerText(), /USD 0.00/);
  assert.match(await card('opencode').innerText(), /Account · Multiple possible accounts/);
  assert.match(await card('pi').innerText(), /Account · Local model/);
  assert.match(await card('kimi').innerText(), /Account · Signed out/);
  assert.match(await card('openclaw').innerText(), /Subscription · Not checked/);
  assert.match(await card('openclaw').innerText(), /Quota · No reading available/);
  assert.match(await card('hermes').innerText(), /Account · Identity not reported/);
  assert.match(await card('hermes').innerText(), /Quota · Last known reading/);
  assert.match(await card('hermes').innerText(), /Week · 0% remaining/);
  assert.doesNotMatch(await page.locator('#quota-rows').innerText(), /acct-12345678|bad00000|example\.test|undefined/);
  for (const width of [320, 390, 1024]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await cards.evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth &&
      el.getBoundingClientRect().right <= window.innerWidth)), 'quota rows fit ' + width + 'px');
  }
  const badRefs = ['acct-ABCDEF12', 'acct-0000000', 'acct-012345678', 'acct-00f9beef\n', ['acct-12345678']];
  for (const [index, accountRef] of badRefs.entries()) {
    const planTier = [-1, 0.5, 65536, '0', null][index];
    await snapshot([{ engine: 'grok', accountState: 'identified', accountRef, planTier, billingModel: 'other' }]);
    assert.doesNotMatch(await card('grok').innerText(), /acct-|Tier|undefined|other/);
  }
});

test('the visible scheduler renews usage only for a capable, connected execution grant', { timeout: 20_000 }, async t => {
  const page = await syntheticScheduler(t);
  const count = () => page.evaluate<number>("sent.filter(f => f.followUsage).length");
  const period = 5 * 60_000;
  assert.equal(await page.getByRole('button', { name: 'Increase budget' }).isDisabled(), true);
  await page.clock.fastForward(period);
  assert.equal(await count(), 0);
  await page.evaluate("document.querySelector('#refresh-quotas').click()");
  assert.equal(await page.evaluate("sent[0].type === 'scheduler_tide_refresh' && !('concurrent' in sent[0])"), true);
  await page.evaluate("peer.events.frame({ type: 'scheduler_event', requestId: sent[0].requestId, ok: true }); ready(false); snapshot(true)");
  await page.clock.fastForward(period);
  assert.equal(await count(), 0);
  await page.evaluate('ready(true); snapshot(true); snapshot(true)');
  assert.equal(await count(), 1);
  await page.clock.fastForward(period);
  assert.equal(await count(), 2);
  await page.evaluate("visibility('hidden')");
  await page.clock.fastForward(period);
  assert.equal(await count(), 2);
  await page.evaluate("visibility('visible')");
  assert.equal(await count(), 3);
  await page.evaluate("peer.canExecute = false; peer.events.state('offline', ''); ready(true)");
  await page.clock.fastForward(period);
  assert.equal(await count(), 3, 'reconnect needs a fresh capability');
  await page.evaluate("snapshot(true); document.querySelector('#close-scheduler').click()");
  await page.clock.fastForward(period);
  assert.equal(await count(), 4);
});
