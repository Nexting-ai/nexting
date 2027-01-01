import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Page } from 'playwright'
import type { PhoneTaskState } from '../../src/mobile-tasks.js'

declare global {
  interface Window {
    startPhone(grant: unknown): Promise<void>
    sessionAction(name: string, args?: unknown): void
    PhoneEvents: { postMessage(data: string): void }
    board?: PhoneTaskState
    chatView?: {
      state: string
      editable: boolean
      rows: { id: string; title: string; source: string }[]
      messages: { text: string; delivery?: string }[]
    }
    revoked?: boolean
    failed?: boolean
    rejectedSend?: boolean
    phoneNotices: string[]
  }
}

/** Exercise the exact script installed by Gradle with a recording native receiver. */
export async function startAndroidAsset(page: Page, grant: unknown) {
  const dir = await mkdtemp(path.join(tmpdir(), 'android-asset-'))
  try {
    const asset = path.join(dir, 'phone.js')
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../build-android.mjs'), asset])
    await page.evaluate(() => {
      window.phoneNotices = []
      window.PhoneEvents = {
        postMessage(message) {
          window.phoneNotices.push(message)
          const { name, value } = JSON.parse(message)
          if (name === 'tasks') window.board = value
          if (name === 'view') window.chatView = value
          if (name === 'revoked') window.revoked = true
          if (name === 'failed') window.rejectedSend = true
          if (name === 'unavailable' || name === 'tasksFailed') window.failed = true
        },
      }
    })
    await page.evaluate(await readFile(asset, 'utf8'))
    await page.evaluate((value) => window.startPhone(value), grant)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
