// node ui/test/typography.mjs <zh ui/dist> <en ui/dist> [screenshot directory]
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const [, , zh, en, images] = process.argv
assert(zh && en, 'Provide both production build directories')
const root = fileURLToPath(new URL('..', import.meta.url))
const at = '2026-11-28T02:40:00Z'
const head = '86f29c69a4111b90fd7547bf48cd82c125a01db9'

function responses(isEnglish) {
  const repository = isEnglish ? 'Billing API' : '账单服务'
  // User-supplied repository content may mix scripts in either edition.
  const title = isEnglish ? 'API 月结 · Statement search' : 'API 月结账单查询'
  const task = { id: 'search', title, revision: 1, repoIds: ['billing'], target: 'repo_accepted',
    goal: isEnglish ? 'Search statements by month and recipient.' : '按月份和收款方查找账单。',
    stage: 'developing', executor: 'codex', activity: {state: 'working', observedAt: at},
    createdAt: at, updatedAt: at, dependencies: [], acceptedSources: {} }
  const completed = (isEnglish
    ? ['Export receipts', 'Download statements', 'Filter by currency', 'Show refunds', 'Review totals', 'Sync invoices']
    : ['导出收据', '下载账单', '按币种筛选', '显示退款', '核对汇总', '同步发票'])
    .map((name, i) => ({ ...task, id: 'done-' + i, title: name, activity: null, stage: 'delivered',
      acceptedSources: {billing: head} }))
  const member = { matrixId: completed[0].id, title: completed[0].title, revision: 1, requestId: 'receipt',
    origin: {kind: 'empty'}, candidateOid: head, integrationEvidenceId: head }
  const digest = 'a'.repeat(64)
  const installation = { observedAt: at, evidenceId: digest, manifestSha256: digest, dmgSha256: digest, excluded: [],
    received: [{matrixId: member.matrixId, title: member.title, revision: 1},
      {matrixId: 'archived-only', title: isEnglish ? 'Bank reconciliation' : '银行对账', revision: 1}] }
  const artifacts = ['v2.4.1', 'v2.4.0'].map((label, i) => ({id: label, label, repoId: 'billing',
    source: head, inUse: i === 0, createdAt: at, installation}))
  return {
    '/api/overview': { repos: [{id: 'billing', name: repository, observedHead: head, trustedHead: head}],
      matrices: [task, ...completed], queue: [], artifacts },
    '/api/local/catalog': {projects: [], csrfToken: 'fixture'},
    '/api/local/agents': {csrfToken: 'fixture', hosts: [{id: 'codex', name: 'Codex', installed: true,
      configured: false, connected: false, status: 'available'}]},
    '/api/repositories/billing/lineage': {repoId: 'billing', observedAt: at, trustedHead: head, nextBefore: null,
      active: [], batches: [{seq: 1, at, kind: 'batch', head, previous: null, members: [member]}],
      timeline: [{id: 'accepted', at, ...member, stage: 'accepted', action: isEnglish ? 'Accepted' : '仓库接收', acceptedOid: head}]},
  }
}

async function style(locator, size, weight, height) {
  const actual = await locator.evaluate(el => {
    const css = getComputedStyle(el)
    return [css.fontSize, css.fontWeight, css.lineHeight, css.letterSpacing]
  })
  assert.deepEqual(actual, [size + 'px', String(weight), height + 'px', 'normal'], locator.toString())
}

async function renderedFonts(page) {
  await page.evaluate(() => document.fonts.ready)
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const {root} = await cdp.send('DOM.getDocument')
    for (const [selector, wanted] of [
      ['.product-signature > span', /Inter/i],
      ['.board-rail-row .board-text', /Inter/i],
      ['.board-rail-row .board-text', /Noto.*Sans.*SC/i],
      ['.board-baseline code', /Roboto.*Mono/i],
    ]) {
      const {nodeId} = await cdp.send('DOM.querySelector', {nodeId: root.nodeId, selector})
      const {fonts} = await cdp.send('CSS.getPlatformFontsForNode', {nodeId})
      assert(fonts.some(f => f.isCustomFont && f.glyphCount > 0 && wanted.test(f.familyName)),
        selector + ' rendered with ' + JSON.stringify(fonts))
    }
  } finally { await cdp.detach() }
}

async function checkLayout(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  assert(overflow <= 1, 'Page extends beyond viewport by ' + overflow + 'px')
}

async function checkHeadingBounds(page) {
  const errors = await page.evaluate(() => {
    const out = []
    const bounds = node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      return range.getBoundingClientRect()
    }
    const track = document.querySelector('.board-rail-head')
    const panel = track.closest('.board-panel-body').getBoundingClientRect()
    let previous = panel.left
    for (const cell of track.children) {
      const box = bounds(cell)
      if (box.left < previous - 1 || box.right > panel.right + 1) out.push(cell.textContent)
      previous = box.right
    }
    for (const title of document.querySelectorAll('.board-panel-heading h2')) {
      const box = bounds(title)
      if (box.right > title.closest('.board-panel').getBoundingClientRect().right + 1) out.push(title.textContent)
    }
    return out
  })
  assert.deepEqual(errors, [], 'Clipped or overlapping headings at ' + page.viewportSize().width + 'px')
}

async function checkPage(page, base, lang, width) {
  const isEnglish = lang === 'en'
  const api = responses(isEnglish)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.route('**/api/**', route => {
    const data = api[new URL(route.request().url()).pathname]
    if (!data) errors.push('Unexpected request: ' + route.request().url())
    return route.fulfill(data ? {json: data} : {status: 404})
  })
  await page.goto(base)
  assert.equal(await page.locator('html').getAttribute('lang'), lang)
  await page.getByRole('treeitem').first().click()
  const section = page.getByRole('heading', {name: isEnglish ? 'Development' : '开发区', exact: true})
  await section.waitFor()
  const pageSize = width === 390 ? 28 : 32
  const pageHeight = width === 390 ? 36 : 40
  await style(page.locator('.board-titlebar h1'), pageSize, 600, pageHeight)
  await style(section, 16, 600, 24)
  await style(page.getByRole('heading', {name: isEnglish ? 'Task history' : '历史需求'}), 16, 600, 24)
  await style(page.locator('.board-rail-row .board-text').first(), 13, 500, 20)
  await style(page.locator('.pgn-democ__name').first(), 13, 500, 20)
  await style(page.locator('.board-baseline code'), 12, 400, 18)
  await style(page.getByRole('tab').first(), 13, 500, 20)
  await renderedFonts(page)
  await checkLayout(page)
  await checkHeadingBounds(page)
  if (width === 1440) {
    for (const boundary of [320, 540, 991, 1160, 1280, width]) {
      await page.setViewportSize({width: boundary, height: 900})
      await checkHeadingBounds(page)
    }
  }
  if (images) await page.screenshot({path: join(images, lang + '-' + width + '-workbench.png')})
  await page.locator('.board-rail-row').first().click()
  const dialog = page.getByRole('dialog')
  await style(dialog.getByRole('heading').first(), 18, 600, 26)
  await style(dialog.locator('dt').first(), 12, 500, 18)
  await style(dialog.locator('dd').first(), 14, 400, 22)
  await checkLayout(page)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state: 'hidden'})
  await page.getByText('v2.4.1', {exact: true}).click()
  await style(dialog.locator('.release-field label'), 12, 500, 18)
  await style(dialog.locator('label[for]').last(), 12, 500, 18)
  await style(dialog.locator('.release-field input'), 14, 400, 22)
  const entries = api['/api/overview'].artifacts[0].installation.received
  for (const {title} of entries) await style(dialog.getByText(title, {exact: true}), 13, 500, 20)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state: 'hidden'})

  await page.getByRole('tab', {name: isEnglish ? 'Repository lineage' : '流转图'}).click()
  await style(page.locator('.et-chip .et-name').first(), 13, 500, 20)
  await style(page.locator('.et-stages > div').first(), 12, 500, 18)
  await style(page.locator('.et-axis text').first(), 12, 400, 18)
  await page.getByRole('button', {name: isEnglish ? 'Search tasks or modules' : '搜索任务或模块'}).click()
  await style(page.getByRole('searchbox'), 14, 400, 22)
  await checkLayout(page)

  await page.goto(new URL('settings', base).href)
  await style(page.locator('.agents-header h1'), pageSize, 600, pageHeight)
  await style(page.locator('.agent-status').first(), 12, 400, 18)
  const connect = page.getByRole('button', {name: isEnglish ? 'Connect Codex' : '连接 Codex'})
  await style(connect, 13, 500, 20)
  await connect.click()
  const confirmation = page.getByRole('alertdialog')
  await style(confirmation.getByRole('heading'), 18, 600, 26)
  const button = confirmation.getByRole('button').last()
  await style(button, 13, 500, 20)
  assert(await button.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Confirmation label clipped')
  await checkLayout(page)
  assert.deepEqual(errors, [])
}

if (images) await mkdir(images, {recursive: true})
const browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {channel: 'chrome'})
try {
  for (const [lang, dist] of [['zh-CN', zh], ['en', en]]) {
    const server = await preview({configFile: false, root, build: {outDir: resolve(dist)}, logLevel: 'error',
      preview: {host: '127.0.0.1', port: 0}})
    try {
      for (const width of [1440, 390]) {
        const page = await browser.newPage({viewport: {width, height: 900}, locale: lang, reducedMotion: 'reduce'})
        page.setDefaultTimeout(8000)
        try { await checkPage(page, server.resolvedUrls.local[0], lang, width) }
        finally { await page.close() }
        console.log('Verified product typography: ' + lang + ', ' + width + 'px')
      }
    } finally { await server.close() }
  }
} finally { await browser.close() }
