// From ui/: node test/edition.mjs /path/to/english/ui/dist
// The directory may also be the ui/dist inside the unpacked English application.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const dist = process.argv[2] ? resolve(process.argv[2]) : resolve(root, 'dist')
const empty = { repos: [], projects: [], matrices: [], queue: [], artifacts: [] }
const repository = 'Garden tools'
const userTitle = '校对花名'
const userGoal = 'Preserve the original title in the garden catalog.'
const observedAt = '2026-11-02T10:30:00Z'
const populated = {
  ...empty,
  repos: [{ id: 'garden', name: repository, observedHead: 'da097ca', trustedHead: 'da097ca' }],
  matrices: [{
    id: 'catalog-title', title: userTitle, goal: userGoal, revision: 1,
    target: 'repo_accepted', repoIds: ['garden'], stage: 'developing', executor: 'codex',
    createdAt: observedAt, updatedAt: observedAt, dependencies: [], acceptedSources: {},
    activity: { state: 'working', observedAt },
  }],
}
const connections = {
  csrfToken: 'fixture',
  hosts: [{ id: 'codex', name: 'Codex', installed: true, configured: false, connected: false, status: 'available' }],
}

async function checkLanguage(page, state) {
  const { lang, texts, overflow } = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll('[aria-label],[title],[placeholder],[alt]'))
      .flatMap(node => ['aria-label','title','placeholder','alt'].map(name => node.getAttribute(name) || ''))
    return {
      lang: document.documentElement.lang,
      texts: [document.title, document.body.innerText, ...labels],
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })
  assert.match(lang, /^en(?:-|$)/i, state)
  for (const text of texts) {
    // An English application must display the original text entered by its users.
    assert.doesNotMatch(text.replaceAll(userTitle, ''), /\p{Script=Han}/u, state + ': ' + text)
  }
  assert.ok(overflow <= 1, state + ': page overflows horizontally by ' + overflow + 'px')
}

async function checkControl(control) {
  await control.scrollIntoViewIfNeeded()
  const { label, visible, clipped } = await control.evaluate(node => {
    const bounds = node.getBoundingClientRect()
    return {
      label: node.getAttribute('aria-label') || node.textContent,
      visible: bounds.width > 0 && bounds.height > 0 && bounds.left >= -1 && bounds.right <= innerWidth + 1,
      clipped: node.scrollWidth > node.clientWidth + 1,
    }
  })
  assert.ok(visible && !clipped, 'Control must fit the viewport and its content: ' + label)
}

const server = await preview({ configFile: false, root, build: { outDir: dist },
  preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
  for (const width of [1440, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN' })
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    let snapshot = empty
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname
      const responses = { '/api/overview': snapshot, '/api/local/catalog': { projects: [], csrfToken: 'fixture' },
        '/api/local/agents': connections }
      if (path in responses && route.request().method() === 'GET') return route.fulfill({ json: responses[path] })
      errors.push('Unexpected API request: ' + route.request().method() + ' ' + path)
      return route.fulfill({ status: 404, body: 'Unsupported fixture operation' })
    })

    await page.goto(server.resolvedUrls.local[0])
    await page.getByRole('heading', { name: 'No repositories yet' }).waitFor()
    await page.evaluate(() => document.fonts.ready)
    const settings = page.getByRole('link', { name: 'Local connections' })
    await checkControl(settings)
    await checkControl(page.getByRole('button', { name: 'Manage projects and repositories' }))
    await checkLanguage(page, 'Empty overview, ' + width)

    snapshot = populated
    await page.reload()
    const crossRepo = page.getByRole('region', { name: 'Tasks across repositories' })
    const taskRow = crossRepo.getByRole('button', { name: new RegExp(userTitle) })
    await taskRow.waitFor()
    await page.getByRole('heading', { name: 'All repositories' }).waitFor()
    await checkLanguage(page, 'Populated overview, ' + width)
    await page.getByRole('treeitem').filter({ hasText: repository }).click()
    await page.getByRole('heading', { name: repository }).waitFor()
    await checkControl(page.getByRole('tab', { name: 'Workbench' }))
    await checkControl(page.getByRole('tab', { name: 'Repository lineage' }))
    await checkLanguage(page, 'Repository workbench, ' + width)

    await page.getByRole('button', { name: new RegExp(userTitle) }).click()
    const details = page.getByRole('dialog')
    await details.getByRole('heading', { name: 'Task details · ' + userTitle }).waitFor()
    await details.getByText(userGoal, { exact: true }).waitFor()
    const close = details.getByRole('button', { name: 'Close details' })
    await checkControl(close)
    await checkLanguage(page, 'Task details, ' + width)
    await close.click()

    await settings.click()
    await page.getByRole('heading', { name: 'Local connections' }).waitFor()
    const connect = page.getByRole('button', { name: 'Connect Codex' })
    await checkControl(connect)
    await checkControl(page.getByRole('button', { name: 'Check again' }))
    await checkLanguage(page, 'Local connections, ' + width)
    await connect.click()
    const confirm = page.getByRole('alertdialog')
    await confirm.getByRole('heading', { name: 'Connect Codex?' }).waitFor()
    const cancel = confirm.getByRole('button', { name: 'Cancel' })
    await checkControl(cancel)
    await checkControl(confirm.getByRole('button', { name: 'Confirm' }))
    await checkLanguage(page, 'Connection confirmation, ' + width)
    await cancel.click()
    await confirm.waitFor({ state: 'hidden' })
    assert.deepEqual(errors, [], 'Browser and request errors at ' + width)
    await page.close()
    console.log('Passed English overview, workbench, task details and connection settings at ' + width + 'px.')
  }
} finally {
  await browser?.close()
  await server.close()
}
