// From ui/: node test/codex-approval.mjs [production ui/dist]
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const dist = resolve(process.argv[2] || resolve(root, 'dist'))
const connectPath = '/api/local/agents/codex/connect'
const approvalPath = '/api/local/agents/codex/allow-always'
const server = await preview({ configFile: false, root, build: { outDir: dist },
  preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
  for (const width of [1440, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } })
    page.setDefaultTimeout(6000)
    const writes = [], errors = []
    page.on('pageerror', e => errors.push(e.message))
    const host = { id: 'codex', name: 'Codex', installed: true, configured: false, connected: false, status: 'available' }
    let rejectApproval = false
    await page.route('**/api/local/agents**', route => {
      const request = route.request(), path = new URL(request.url()).pathname
      if (request.method() === 'GET' && path === '/api/local/agents') {
        return route.fulfill({ json: { hosts: [host], csrfToken: 'fixture' } })
      }
      if (request.method() === 'POST' && request.headers()['x-pararepo-csrf'] === 'fixture' && request.postData() === '{}') {
        writes.push(path)
        if (path === connectPath) Object.assign(host, { configured: true, status: 'awaiting_host' })
        if (path === approvalPath && rejectApproval) {
          return route.fulfill({ status: 409, json: { error: { message: 'Approval declined.' } } })
        }
        if (path === connectPath || path === approvalPath) return route.fulfill({ json: { result: host } })
      }
      errors.push(request.method() + ' ' + path)
      return route.fulfill({ status: 400, body: 'Unexpected fixture operation.' })
    })
    await page.goto(new URL('/settings', server.resolvedUrls.local[0]).href)
    const english = await page.locator('html').getAttribute('lang') === 'en'
    const connect = page.getByRole('button', { name: english ? 'Connect Codex' : '连接 Codex' })
    const allow = page.getByRole('button', { name: english ? 'Always allow Codex to use Pararepo tools' : '始终允许 Codex 使用 Pararepo 工具' })
    const dialog = page.getByRole('alertdialog')
    const confirm = dialog.getByRole('button', { name: english ? 'Confirm' : '确认' })
    await connect.waitFor()
    assert.equal(await allow.count(), 0)
    await connect.click()
    await confirm.click()
    await allow.waitFor()
    assert.deepEqual(writes, [connectPath])
    await allow.click()
    const contents = await dialog.innerText()
    const scope = english ? ['your chats on this computer', 'including write operations', 'individual tools take precedence', 'Other services keep their own settings']
      : ['适用于各个对话', '包括写入操作', '单个工具已有的审批设置优先', '其他服务使用各自的设置']
    for (const term of scope) assert.ok(contents.includes(term), term)
    await dialog.getByRole('button', { name: english ? 'Cancel' : '取消' }).click()
    assert.deepEqual(writes, [connectPath])
    await allow.click()
    await confirm.click()
    const saved = page.getByRole('status').filter({hasText: english ? 'Codex confirmed it saved' : 'Codex 已确认保存'})
    await saved.waitFor()
    assert.deepEqual(writes, [connectPath, approvalPath])
    Object.assign(host, { connected: true, status: 'connected' })
    await page.reload()
    await allow.waitFor()
    assert.equal(await saved.count(), 0)
    rejectApproval = true
    await allow.click()
    await confirm.click()
    await page.getByRole('alert').filter({ hasText: 'Approval declined.' }).waitFor()
    assert.equal(await saved.count(), 0)
    rejectApproval = false
    await allow.click()
    await confirm.click()
    await saved.waitFor()
    assert.deepEqual(writes, [connectPath, approvalPath, approvalPath, approvalPath])
    assert.deepEqual(errors, [])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await page.close()
    console.log('Verified Codex approval in ' + (english ? 'English' : 'Chinese') + ' at ' + width + 'px.')
  }
} finally {
  await browser?.close()
  await server.close()
}
