import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { before, after, test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { normalizeCodexControlRequest, codexControlDescriptorFromInput, normalizeCodexControlAnswer, type CodexControlMethod } from '../../../packages/bridge/cc-bridge/src/engine/codex-control.js';

let browser: Browser;
let script: string;
before(async () => {
  const bundled = chromium.executablePath();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || (existsSync(bundled) ? bundled : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.ok(existsSync(executablePath), 'Install Playwright Chromium or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH');
  const result = await build({ entryPoints: [fileURLToPath(new URL('../src/codex.ts', import.meta.url))], bundle: true, platform: 'browser', format: 'iife', globalName: 'CodexUI', write: false });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ executablePath, headless: true });
});
after(async () => { await browser?.close(); });

async function mount(t: TestContext, method: CodexControlMethod, params: Record<string, unknown>) {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.setContent('<main id="card"></main>'); await page.addScriptTag({ content: script });
  const input = normalizeCodexControlRequest({ id: 'native-request:1', method, params }, 'control:1').input;
  const supported = await page.evaluate(input => {
    const globals = window as any; globals.answers = new Map();
    return globals.CodexUI.appendCodexControls(document.querySelector('#card'), input, (label: string, read: () => unknown) => globals.answers.set(label, read));
  }, input);
  const read = async (label: string) => {
    const answer = await page.evaluate(label => (window as any).answers.get(label)(), label);
    const descriptor = codexControlDescriptorFromInput(input)!;
    assert.deepEqual(normalizeCodexControlAnswer(descriptor, answer), answer, 'Rendered browser response must normalize identically on the native bridge');
    return answer;
  };
  return { page, supported, read };
}
const actionNames = (page: Page): Promise<string[]> => page.evaluate(() => [...(window as any).answers.keys()]);

test('Codex command and file controls use only offered native decisions', async t => {
  const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };
  const command = await mount(t, 'item/commandExecution/requestApproval', { availableDecisions: [amendment, 'decline'] });
  assert.equal(command.supported, true);
  const names = await actionNames(command.page); assert.equal(names.length, 1); assert.match(names[0], /git/);
  assert.deepEqual(await command.read(names[0]), { decision: amendment });
  assert.equal(names.includes('Allow once'), false);
  const files = await mount(t, 'item/fileChange/requestApproval', { availableDecisions: ['accept', 'decline'] });
  assert.deepEqual(await actionNames(files.page), ['Allow once']);
  assert.deepEqual(await files.read('Allow once'), { decision: 'accept' });
  const none = await mount(t, 'item/commandExecution/requestApproval', { availableDecisions: ['decline'] });
  assert.deepEqual(await actionNames(none.page), []);
});

test('Codex questions retain exact labels and reject missing choices', async t => {
  const { page, read } = await mount(t, 'item/tool/requestUserInput', { questions: [
    { id: 'native:q', question: 'Choose target', options: [{ label: 'Production (read only)' }, { label: 'Local' }], isOther: false },
    { id: 'native:other', question: 'Choose approach', options: [{ label: 'Default' }], isOther: true },
    { id: 'native:secret', question: 'Temporary answer', isSecret: true },
  ] });
  assert.equal(await page.locator('textarea').count(), 0);
  assert.equal(await page.getByLabel('Choose target', { exact: true }).evaluate(node => node.tagName), 'SELECT');
  assert.equal(await page.locator('input[type=password]').count(), 1);
  await assert.rejects(read('Send answers'), /Choose an answer/);
  await page.getByLabel('Choose target', { exact: true }).selectOption({ label: 'Production (read only)' });
  await page.getByLabel('Choose approach', { exact: true }).selectOption('other');
  await page.getByLabel('Choose approach — other answer', { exact: true }).fill('My exact custom answer');
  await page.getByLabel('Temporary answer', { exact: true }).fill('synthetic answer');
  assert.deepEqual(await read('Send answers'), { answers: {
    'native:q': { answers: ['Production (read only)'] }, 'native:other': { answers: ['My exact custom answer'] }, 'native:secret': { answers: ['synthetic answer'] },
  } });
});

test('Codex permissions are restricted to the requested capabilities for this turn', async t => {
  const permissions = { network: { enabled: true }, fileSystem: { read: ['/synthetic/project'], write: [] } };
  const { page, read } = await mount(t, 'item/permissions/requestApproval', { permissions });
  assert.deepEqual(await actionNames(page), ['Allow requested permissions for this turn']);
  assert.deepEqual(await read('Allow requested permissions for this turn'), { permissions, scope: 'turn' });
  assert.match(await page.locator('pre').innerText(), /synthetic\/project/);
});

test('Codex MCP form controls preserve typed primitive values and native constraints', async t => {
  const { page, read } = await mount(t, 'mcpServer/elicitation/request', { mode: 'form', requestedSchema: {
    type: 'object', required: ['name', 'count', 'ratio', 'confirmed', 'choice', 'scopes'], properties: {
      name: { type: 'string', title: 'Name', minLength: 2 }, count: { type: 'integer', minimum: 1, maximum: 3 },
      ratio: { type: 'number', minimum: 0 }, confirmed: { type: 'boolean' },
      choice: { type: 'string', oneOf: [{ const: '', title: 'Empty value' }, { const: 'native-choice', title: 'Friendly choice' }] },
      scopes: { type: 'array', items: { type: 'string', anyOf: [{ const: 'read', title: 'Read only' }, { const: 'write', title: 'Write' }] } },
      optional: { type: 'boolean' }, note: { type: 'string' },
    },
  } });
  await assert.rejects(read('Send form'), /Complete count/);
  await page.getByLabel('Name', { exact: true }).fill('Example');
  await page.getByLabel('count', { exact: true }).fill('2.5');
  await page.getByLabel('ratio', { exact: true }).fill('0.25');
  await page.getByLabel('confirmed', { exact: true }).selectOption('false');
  await page.getByLabel('choice', { exact: true }).selectOption({ label: 'Empty value' });
  await page.getByLabel('Read only', { exact: true }).check();
  await assert.rejects(read('Send form'), /Choose a valid answer/);
  await page.getByLabel('count', { exact: true }).fill('2');
  assert.deepEqual(await read('Send form'), { action: 'accept', content: { name: 'Example', count: 2, ratio: 0.25, confirmed: false, choice: '', scopes: ['read'] }, _meta: null });
  await page.getByLabel('count', { exact: true }).fill('4');
  await assert.rejects(read('Send form'), /Choose a valid answer/);
});

test('Unsupported Codex controls and MCP schemas do not create an accept action or partial form', async t => {
  for (const params of [
    { mode: 'url', url: 'https://example.invalid' },
    { mode: 'form', requestedSchema: { type: 'object', properties: { validFirst: { type: 'string' }, unsupported: { type: 'object' } } } },
  ]) {
    const { page, supported } = await mount(t, 'mcpServer/elicitation/request', params);
    assert.equal(supported, false); assert.deepEqual(await actionNames(page), []);
    assert.equal(await page.locator('#card').innerHTML(), '');
  }
  const { page } = await mount(t, 'item/commandExecution/requestApproval', {});
  assert.equal(await page.evaluate(() => (window as any).CodexUI.appendCodexControls(document.createElement('div'), { command: 'unknown legacy descriptor' }, () => { throw new Error('must not approve'); })), false);
});
