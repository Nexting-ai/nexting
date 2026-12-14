// The tasks section of the scheduler page, driven in a real browser over the encrypted scheduler channel:
// hand work over, see who it went to, say whether that was right, hand it to someone else, follow up, confirm a plan.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { generateDeviceKeyPair } from '../../../packages/bridge/cc-bridge/src/e2e/crypto.js';
import { memorySessionKeyPersistence, SessionKeyStore } from '../../../packages/bridge/cc-bridge/src/e2e/key-store.js';
import { configureSelfHostedEnvironment } from '../../../packages/bridge/cc-bridge/src/selfhost/config.js';
import { startSchedulerBridge } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-bridge.js';
import { SCHEDULER_ENGINES } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js';
import { createAgentControlService } from '../../../packages/relay/src/server.js';
import { initializeState } from '../../../packages/relay/src/state.js';

test('paired Web delegates, reassigns, follows up, confirms a plan and answers task and tool approvals', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nac-web-dispatch-'));
  const project = path.join(root, 'project');
  const profile = path.join(root, 'profile');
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
  await mkdir(project, { recursive: true });
  await mkdir(profile, { mode: 0o700 });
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
  const runs: string[] = [];
  let external = false;
  let askTool = false;
  const decisions: boolean[] = [];
  let blockRefresh: Promise<void> | undefined;
  const quota = (engine: 'cc' | 'codex') => async () => {
    if (blockRefresh) await blockRefresh;
    return { engine, sourceAt: now, observedAt: now, windows: [{ id: 'seven_day', label: 'Weekly', usedPercent: 20, resetsAt: now + 72 * 3_600_000, lengthMinutes: 10_080 }] };
  };
  bridge = startSchedulerBridge(connection, profile, keys, {
    now: () => now, debounceMs: 5, allowedRoots: [project],
    quotaSources: { cc: quota('cc'), codex: quota('codex') },
    runnerFactory: deps => options => {
      if (askTool && !options.readOnly) {
        const controller = new AbortController();
        const done = (async () => {
          const allowed = await deps.requestToolApproval?.({
            engine: options.engine, cwd: options.cwd, tool: 'Write', input: JSON.stringify({ path: 'report.txt' }),
          }, controller.signal);
          decisions.push(allowed === true);
          return { kind: 'done' as const, text: '交回：工具请求完成', usage: null, costUsd: null };
        })();
        return { done, stop() { controller.abort(); } };
      }
      let text = '';
      if (!options.readOnly) { runs.push('write:' + options.engine); text = '交回：写好了'; }
      else if (external && /写一张工单/.test(options.prompt)) text = JSON.stringify({
        title: 'Report delivery', steps: [{ act: 'Send report', kind: 'external', size: 'S', brief: 'Send the reviewed report', inputs: [], acceptance: 'sent' }],
      });
      else if (/写一张工单/.test(options.prompt)) text = JSON.stringify({ title: options.prompt.includes('second') ? 'Second task' : 'First task', steps: [{ act: '写', kind: 'write', size: 'S', brief: 'b', inputs: [], acceptance: 'a' }] });
      else if (/你是检查员/.test(options.prompt)) text = '结论：通过\n性质：新要求\n交回：好';
      const usage = /写一张工单/.test(options.prompt) && options.prompt.includes('budget case')
        ? { input: 120, output: 0, cacheRead: 0, cacheWrite: 0 } : null;
      return { done: Promise.resolve({ kind: 'done' as const, text, usage, costUsd: null }), stop() {} };
    },
  });
  await bridge.tide.refreshAll(true);
  bridge.kernel.setPrefs({ order: ['codex', 'cc'], off: SCHEDULER_ENGINES.filter(engine => engine !== 'codex' && engine !== 'cc') });
  bridge.kernel.setMode('auto');
  const kernel = bridge.kernel;
  const works = () => [...kernel.works.values()].sort((a, b) => a.createdAt - b.createdAt);

  const bundled = chromium.executablePath();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    || (existsSync(bundled) ? bundled : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const browserErrors: string[] = [];
  page.on('pageerror', error => browserErrors.push(error.message));
  const pairing = { ...owner.web, serverUrl: origin };
  await page.goto(origin + '/#pair=' + Buffer.from(JSON.stringify(pairing)).toString('base64url'));

  // Hand a piece of work over from the page.
  await page.locator('#dispatch-send:enabled').waitFor({ timeout: 10_000 });
  await page.locator('#dispatch-text').fill('write the first summary');
  await page.locator('#dispatch-cwd').fill(project);
  await page.locator('#dispatch-send').click();
  const first = page.locator('.dispatch-card', { hasText: 'First task' }).first();
  await first.locator('text=Completed').waitFor({ timeout: 15_000 });
  const a = works()[0];
  const ownerName = a.owner === 'cc' ? 'Claude Code' : 'Codex';
  const other = a.owner === 'cc' ? 'codex' : 'cc';
  const otherName = other === 'cc' ? 'Claude Code' : 'Codex';
  await first.getByText('Given to ' + ownerName).waitFor();
  await first.getByText('Right agent for this?').waitFor();
  assert.equal(a.decided, true);

  // Thumbs down, then who they would rather have had; then take the rating back.
  await first.locator('[data-rate=down]').click();
  await first.getByText('Would rather have had').waitFor();
  await first.locator(`[data-want=${other}]`).click();
  await first.getByText('Noted: you would rather have had ' + otherName + ' for this.').waitFor();
  assert.deepEqual([kernel.works.get(a.id)!.routeRating, kernel.works.get(a.id)!.routeWant], ['down', other]);
  await first.locator('[data-rate=down]').click();
  await first.getByText('Right agent for this?').waitFor();
  assert.equal(kernel.works.get(a.id)!.routeRating, undefined);
  await first.locator('[data-rate=up]').click();
  await first.getByText('Noted.').waitFor();
  assert.equal(kernel.works.get(a.id)!.routeRating, 'up');

  // Follow up on finished work: it opens again and finishes again.
  await first.getByRole('button', { name: 'Follow up' }).click();
  await first.getByLabel('Follow-up').fill('add a closing line');
  await first.getByRole('button', { name: 'Send' }).click();
  for (let i = 0; i < 200 && (kernel.works.get(a.id)!.followups?.length ?? 0) < 1; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(kernel.works.get(a.id)!.followups?.[0]?.text, 'add a closing line');
  await first.locator('text=Completed').waitFor({ timeout: 15_000 });

  // Hand the finished work to someone else: the same request runs again with them, the first stays as it was.
  await first.getByRole('button', { name: 'Hand to someone else' }).click();
  await first.locator(`[data-give=${other}]`).click();
  for (let i = 0; i < 200 && works().length < 2; i++) await new Promise(r => setTimeout(r, 25));
  const b = works()[1];
  assert.deepEqual([b.replaces, b.prefer, b.text], [a.id, [other], a.text]);
  for (let i = 0; i < 400 && kernel.works.get(b.id)!.status !== 'done'; i++) await new Promise(r => setTimeout(r, 25));
  assert.deepEqual([kernel.works.get(b.id)!.owner, kernel.works.get(a.id)!.status], [other, 'done']);
  assert.ok(runs.includes('write:' + other));
  await page.locator(`.dispatch-card[data-work-id="${b.id}"]`).getByText('Given to ' + otherName).waitFor();

  // Where the user confirms each plan first: the card waits, and "Do it this way" starts it.
  kernel.setMode('confirm');
  await page.locator('#dispatch-text').fill('write the second summary');
  await page.locator('#dispatch-cwd').fill(project);
  await page.locator('#dispatch-send').click();
  const second = page.locator('.dispatch-card', { hasText: 'Second task' }).first();
  await second.getByRole('button', { name: 'Do it this way' }).waitFor({ timeout: 15_000 });
  const c = works()[2];
  assert.deepEqual([c.status, c.go], ['planned', false]);
  await second.getByRole('button', { name: 'Do it this way' }).click();
  await second.locator('text=Completed').waitFor({ timeout: 15_000 });
  assert.equal(kernel.works.get(c.id)!.status, 'done');

  // Redeem a new invitation like the self-hosted phone guide. The two chat channels
  // must not hide the explicitly granted scheduler or require a chat bridge to be online.
  const invitation = await fetch(origin + '/selfhost/invitations', {
    method: 'POST', headers: { authorization: 'Bearer ' + owner.adminToken, 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'browser', engines: ['cc', 'codex', 'scheduler'] }),
  });
  assert.equal(invitation.status, 201);
  const { url } = await invitation.json();
  await page.goto('about:blank');
  await page.goto(url);
  await page.locator('#open-scheduler').click({ timeout: 5_000 });
  await page.locator('#dispatch-send:enabled').waitFor({ timeout: 10_000 });

  // Plan confirmation and permission to perform an external step are independent decisions.
  kernel.setMode('auto');
  external = true;
  for (const allow of [false, true]) {
    const writes = runs.filter(run => run.startsWith('write:')).length;
    const gated = await kernel.create('Send report', project);
    const row = page.locator('.dispatch-card[data-work-id="' + gated.id + '"]');
    await row.getByText('Waiting for approval').waitFor({ timeout: 5_000 });
    assert.equal(runs.filter(run => run.startsWith('write:')).length, writes);
    const button = row.getByRole('button', { name: allow ? 'Approve step' : 'Deny and cancel task' });
    await button.waitFor({ timeout: 3_000 });
    if (allow && process.env.GATE_SCREENSHOT) await row.screenshot({ path: process.env.GATE_SCREENSHOT });
    await button.click();
    await row.getByText(allow ? 'Completed' : 'Cancelled', { exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(kernel.works.get(gated.id)?.status, allow ? 'done' : 'cancelled');
    assert.equal(runs.filter(run => run.startsWith('write:')).length, writes + Number(allow));
  }

  external = false;
  askTool = true;
  for (const allow of [false, true]) {
    const task = await kernel.create('Request a tool', project);
    const row = page.locator('.dispatch-card[data-work-id="' + task.id + '"]');
    await row.getByText(/report.txt/).waitFor({ timeout: 5_000 });
    const button = row.getByRole('button', { name: allow ? 'Allow once' : 'Deny tool' });
    if (allow && process.env.TOOL_SCREENSHOT) await row.screenshot({ path: process.env.TOOL_SCREENSHOT });
    await button.evaluate((node: HTMLButtonElement) => { node.click(); node.click(); });
    await row.getByText('Completed', { exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(kernel.works.get(task.id)?.status, 'done');
  }
  assert.deepEqual(decisions, [false, true]);

  // A slow usage reader must not block the budget decision or take ownership of its receipt.
  askTool = false;
  const gated = await kernel.create('budget case', project, ['codex'], { budget: 100 });
  const row = page.locator('.dispatch-card[data-work-id="' + gated.id + '"]');
  await row.getByText('Used 120 tokens · Raise the limit from 100 to 170').waitFor({ timeout: 5_000 });
  const allow = row.getByRole('button', { name: 'Increase budget' });
  let release!: () => void;
  blockRefresh = new Promise(resolve => { release = resolve; });
  try {
    await page.locator('#refresh-quotas').click();
    await page.getByRole('button', { name: 'Refreshing…' }).waitFor({ timeout: 3_000 });
    await allow.click({ timeout: 3_000 });
    await row.getByText('Completed', { exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(gated.budget, 170);
    assert.equal(gated.used, 120);
    assert.equal(await page.locator('#refresh-quotas').isEnabled(), false);
  } finally {
    release();
    blockRefresh = undefined;
  }
  await page.locator('#refresh-quotas:enabled').waitFor({ timeout: 5_000 });

  if (process.env.DISPATCH_SCREENSHOT) await page.screenshot({ path: process.env.DISPATCH_SCREENSHOT, fullPage: true });
  assert.deepEqual(browserErrors, []);
});
