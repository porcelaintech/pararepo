import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const [, , filename, screenshotDir] = process.argv
assert(filename, 'Usage: node ui/preview/check-typography.mjs <preview.html> [screenshot-directory]')
const previewURL = pathToFileURL(path.resolve(filename)).href
const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH }
  : { channel: 'chrome' })

try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1,
    offline: true, reducedMotion: 'reduce', locale: 'zh-CN',
  })
  const externalRequests = []
  context.on('request', request => {
    const url = request.url()
    if (url !== previewURL && !/^(about:|blob:|data:)/.test(url)) externalRequests.push(url)
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10000)
  await page.goto(previewURL)
  const frame = page.frameLocator('#product')
  const current = page.getByRole('button', { name: '当前字体', exact: true })
  const standard = page.getByRole('button', { name: '新规范', exact: true })
  const pageTitle = frame.locator('.board-titlebar h1')
  const section = frame.getByRole('heading', { name: '开发区', exact: true })
  const history = frame.getByRole('heading', { name: '历史需求', exact: true })
  const taskRow = frame.locator('.board-rail-row').first()
  const taskName = taskRow.locator('.board-text')

  const checkStyle = async (locator, size, weight, lineHeight) => {
    const style = await locator.evaluate(async node => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const { fontSize, fontWeight, lineHeight } = getComputedStyle(node)
      return [fontSize, fontWeight, lineHeight]
    })
    assert.deepEqual(style, [size + 'px', String(weight), lineHeight + 'px'], locator.toString())
  }
  const capture = async name => {
    if (!screenshotDir) return
    await mkdir(screenshotDir, { recursive: true })
    await page.locator('#product').screenshot({ path: path.join(screenshotDir, name + '.png') })
  }

  await taskName.waitFor()
  const name = (await taskName.innerText()).trim()
  assert(name.length > 0)
  await current.click()
  await checkStyle(section, 15, 700, 24)
  await checkStyle(history, 14, 600, 16)
  await standard.click()
  await checkStyle(pageTitle, 32, 600, 40)
  await checkStyle(section, 16, 600, 24)
  await checkStyle(history, 16, 600, 24)
  await checkStyle(taskName, 13, 500, 20)
  await checkStyle(frame.locator('.pgn-democ__name').first(), 13, 500, 20)
  await checkStyle(frame.locator('.board-baseline code'), 12, 400, 18)

  const fonts = await taskName.evaluate(async node => {
    const fonts = node.ownerDocument.fonts
    await fonts.ready
    return [...new Set(Array.from(fonts).filter(face => face.status === 'loaded')
      .map(face => face.family.replace(/["']/g, '')))]
  })
  for (const family of ['Inter Variable', 'Noto Sans SC Variable', 'Roboto Mono Variable']) {
    assert(fonts.includes(family), 'Font not loaded: ' + family)
  }
  // Computed font-family gives the fallback stack. Check the faces that drew the glyphs.
  const devtools = await context.newCDPSession(page)
  await devtools.send('DOM.enable')
  await devtools.send('CSS.enable')
  const { root } = await devtools.send('DOM.getDocument')
  const iframe = await devtools.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#product' })
  const { node } = await devtools.send('DOM.describeNode', { nodeId: iframe.nodeId, pierce: true })
  const { nodeIds } = await devtools.send('DOM.pushNodesByBackendIdsToFrontend', {
    backendNodeIds: [node.contentDocument.backendNodeId],
  })
  for (const [selector, face] of [
    ['.product-signature > span', /Inter/i], ['.board-rail-row .board-text', /Noto.*Sans.*SC/i],
    ['.board-baseline code', /Roboto.*Mono/i],
  ]) {
    const { nodeId } = await devtools.send('DOM.querySelector', { nodeId: nodeIds[0], selector })
    const rendered = await devtools.send('CSS.getPlatformFontsForNode', { nodeId })
    assert(rendered.fonts.some(font => font.isCustomFont && face.test(font.familyName) && font.glyphCount > 0),
      selector + ' rendered with ' + JSON.stringify(rendered.fonts))
  }
  await devtools.detach()
  await capture('workbench')
  await taskRow.click()
  const dialog = frame.getByRole('dialog')
  const detailTitle = dialog.getByRole('heading', { name: '需求详情 · ' + name, exact: true })
  await detailTitle.waitFor()
  await checkStyle(detailTitle, 18, 600, 26)
  await checkStyle(dialog.locator('dt').first(), 12, 500, 18)
  await checkStyle(dialog.locator('dd').first(), 14, 400, 22)
  await current.click()
  await checkStyle(detailTitle, 16, 700, 23.2)
  await standard.click()
  await checkStyle(detailTitle, 18, 600, 26)
  await capture('detail')

  await dialog.getByRole('button', { name: '关闭详情' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await checkStyle(pageTitle, 28, 600, 36)
  assert(await pageTitle.evaluate(node => node.ownerDocument.documentElement.scrollWidth <= innerWidth),
    'Narrow preview should fit the product viewport')
  await page.getByRole('button', { name: '连接设置', exact: true }).click()
  const settings = frame.locator('.agents-header h1')
  await settings.waitFor()
  await checkStyle(settings, 28, 600, 36)
  await page.getByRole('button', { name: '需求详情', exact: true }).click()
  await frame.locator('.bdg-title-row h2').waitFor()
  await page.getByRole('button', { name: '工作台', exact: true }).click()
  await taskName.waitFor()
  await frame.locator('.bdg-dialog').waitFor({ state: 'hidden' })
  assert.deepEqual(errors, [], 'Browser errors')
  assert.deepEqual(externalRequests, [], 'The standalone preview requested an external resource')
  console.log('Verified offline workbench, detail and settings; both font modes, desktop and narrow sizes.')
  console.log('Loaded fonts:', fonts.join(', '))
} finally {
  await browser.close()
}
