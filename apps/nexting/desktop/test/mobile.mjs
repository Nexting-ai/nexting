// The test runner sends pixels over IPC. No invitation goes into an argument,
// report, screenshot, command history, or remote QR decoding service.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import jsQR from 'jsqr'

const {chromium}=createRequire(new URL('../../../web/package.json',import.meta.url))('playwright')
let browser
let stage='decode'
try {
  const [{pixels,origin}]=await once(process,'message')
  const png=PNG.sync.read(Buffer.from(pixels.slice(pixels.indexOf(',')+1),'base64'))
  const qr=jsQR(new Uint8ClampedArray(png.data),png.width,png.height)
  assert.ok(qr && new URL(qr.data).origin===origin && new URL(qr.data).hash.startsWith('#invite='))
  stage='launch'
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined})
  const phone=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,locale:'zh-CN'})
  const page=await phone.newPage()
  const errors=[]
  page.on('pageerror',()=>errors.push('renderer'))
  const sockets=[]
  page.on('websocket',socket=>sockets.push(socket))
  stage='claim'
  const redeemed=page.waitForResponse(r=>r.url().endsWith('/selfhost/invitations/redeem'))
  await page.goto(qr.data)
  assert.equal((await redeemed).status(),201)
  assert.ok(page.url()===origin+'/')
  stage='encrypted scope'
  await page.locator('#scheduler-dialog[open] #scheduler-view-only:not([hidden])').waitFor({timeout:25000})
  stage='view only'
  assert.ok(await page.locator('#dispatch-send').isDisabled())
  stage='quota scope'
  assert.equal(await page.locator('#quota-rows > *').count(),0)
  stage='scheduler readiness'
  await page.waitForFunction(()=>document.querySelector('#scheduler-status').textContent==='',null,{timeout:12000})
  stage='socket'
  const socket=sockets.find(s=>!s.isClosed())
  assert.ok(socket)
  stage='mobile layout'
  if(process.env.COMMUNITY_TEST_SCREENS) await page.screenshot({path:join(process.env.COMMUNITY_TEST_SCREENS,'mobile-scheduler.png')})
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  stage='replay'
  const other=await browser.newPage()
  const duplicate=other.waitForResponse(r=>r.url().endsWith('/selfhost/invitations/redeem'))
  await other.goto(qr.data)
  assert.equal((await duplicate).status(),410)
  await other.close()
  stage='resume'
  await page.reload()
  await page.locator('#scheduler-dialog[open] #scheduler-view-only:not([hidden])').waitFor({timeout:25000})
  const active=sockets.find(s=>s!==socket&&!s.isClosed())
  assert.ok(active)
  stage='revoke'
  const closed=active.waitForEvent('close',{timeout:18000})
  process.send('connected')
  await closed
  await page.waitForFunction(()=>document.querySelector('#scheduler-status')?.textContent,{},{timeout:12000})
  assert.ok(await page.locator('#dispatch-send').isDisabled())
  assert.equal(errors.length,0)
  process.send('revoked')
} catch (err) {
  process.stderr.write('Mobile web check failed at '+stage+' ('+err.name+')\n')
  process.exitCode=1
} finally {
  await browser?.close()
  if (process.connected) process.disconnect()
}
