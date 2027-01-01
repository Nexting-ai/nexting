import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import path from 'node:path'
import { chromium } from 'playwright'
import { phoneWorkspace } from './helpers/phone-workspace.js'
import { startAndroidAsset } from './helpers/android-asset.js'
import type { TaskAction } from '../src/mobile-tasks.js'

test(
  'Android phone asset delivers a scoped task and never authorizes the refused tool',
  { timeout: 45000 },
  async (t) => {
    const fixture = await phoneWorkspace()
    t.after(fixture.stop)
    const browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
        (existsSync(chromium.executablePath())
          ? chromium.executablePath()
          : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    })
    t.after(() => browser.close())
    const page = await browser.newPage()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.setDefaultTimeout(8000)
    const url = fixture.origin + '/'
    const raw: string[] = []
    page.on('websocket', (ws) => {
      assert.equal(ws.url(), fixture.origin.replace(/^http/, 'ws') + '/selfhost/connect')
      ws.on('framesent', (f) => raw.push(String(f.payload)))
      ws.on('framereceived', (f) => raw.push(String(f.payload)))
    })
    const invitation = new URL(await fixture.invite())
    assert.equal(invitation.origin, fixture.origin)
    const response = await fetch(fixture.origin + '/selfhost/invitations/redeem', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + invitation.hash.slice(8) },
    })
    assert.ok(response.ok)
    const grant = (await response.json()) as { deviceId: string; token: string }
    await page.goto(url)
    await startAndroidAsset(page, grant)
    await page.waitForFunction(() => window.failed || window.board?.canCreate)
    assert.equal(await page.evaluate(() => !!window.failed), false)
    const denied = await page.evaluate(async () => {
      const errors = []
      for (const path of [location.origin + '/selfhost/admin', 'https://relay.invalid/api/v1/me']) {
        try {
          await fetch(path)
        } catch (error) {
          errors.push((error as Error).message)
        }
      }
      try {
        new WebSocket(location.origin.replace('http', 'ws') + '/other')
      } catch (error) {
        errors.push((error as Error).message)
      }
      return errors
    })
    assert.deepEqual(denied, ['Unexpected relay API', 'Unexpected relay API', 'Unexpected relay socket'])
    const act = (action: TaskAction) =>
      page.evaluate((action) => window.sessionAction('task', { ...action, view: window.board!.view }), action)
    await act({ action: 'create', text: 'Create a local test note', cwd: fixture.project })
    await page.waitForFunction(() => !window.board?.pending && window.board?.works[0]?.canStart)
    const planned = await page.evaluate(() => window.board!.works[0])
    assert.deepEqual(planned.planned, ['notes.txt'])
    await act({ action: 'go', workId: planned.id })
    for (const [file, decision] of [
      ['declined.txt', 'deny'],
      ['notes.txt', 'approve'],
    ] as const) {
      await page.waitForFunction(
        (file) =>
          window.board?.editable && window.board.works[0]?.gates.some((g) => g.actionable && g.brief.includes(file)),
        file
      )
      const gate = await page.evaluate(
        (file) => window.board!.works[0].gates.find((g) => g.brief.includes(file))!,
        file
      )
      assert.ok(gate.tool)
      await act({ action: decision, workId: planned.id, stepId: gate.id })
    }
    await page.waitForFunction(() => window.board?.works[0]?.status === 'done')
    assert.match(await page.evaluate(() => window.board!.works[0].report ?? ''), /Saved approved note/)
    assert.deepEqual(fixture.operations, ['refused:declined.txt', 'allowed:notes.txt', 'review'])
    assert.equal(existsSync(path.join(fixture.project, 'declined.txt')), false)
    assert.equal(await readFile(path.join(fixture.project, 'notes.txt'), 'utf8'), 'Approved on the phone\n')
    assert.ok(raw.length && raw.every((frame) => !frame.includes('notes.txt') && !frame.includes(fixture.project)))
    assert.equal(
      await page.evaluate(
        (token) => JSON.stringify([localStorage, sessionStorage, window.phoneNotices]).includes(token),
        grant.token
      ),
      false
    )
    await fixture.revoke(grant.deviceId)
    await page.waitForFunction(() => window.revoked)
    assert.deepEqual(errors, [])
  }
)
