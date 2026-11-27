import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const time = '2026-11-22T04:00:00Z'
const longTitle = '核对全部已完成会话、修订、工作区和发布记录'
const longHistoryTitle = '校正 Figma 工作台图标与文字对齐'
const question = '是否确认本轮发布需要包含全部已完成的改动和来源回执？'
const release = {
  id: 'release', title: longTitle, goal: longTitle, target: 'release',
  stage: 'developing', revision: 1, repoIds: ['repo'], createdAt: time, updatedAt: time,
  reason: null, dependencies: [], acceptedSources: {}, delivery: null,
  activity: { state: 'awaiting_user', question, observedAt: time },
}
const snapshot = {
  repos: [{ id: 'repo', name: 'pararepo', observedHead: '8169e43', trustedHead: '8169e43', trustedHeadCommittedAt: time }],
  matrices: [
    release,
    { ...release, id: 'short', title: '发布修复', releaseProgress: 'awaiting_installation', activity: null },
    { ...release, id: 'development', title: '调整工作台布局', target: 'repo_accepted', executor: 'codex' },
    { ...release, id: 'history', title: '恢复发布区单行排版', target: 'repo_accepted', stage: 'delivered', activity: null },
    { ...release, id: 'superseded', title: longHistoryTitle, target: 'repo_accepted', stage: 'superseded', activity: null },
    ...Array.from({ length: 203 }, (_, index) => ({
      ...release, id: 'history-' + index, title: '历史记录 ' + (index + 3),
      goal: '', target: 'repo_accepted', stage: 'delivered', activity: null,
      updatedAt: new Date(Date.parse(time) - (index + 1) * 60_000).toISOString(),
    })),
  ],
  queue: [],
  artifacts: [
    { id: 'current', label: 'Pararepo 0.1.2 · Demo 基线及收尾修复', repoId: 'repo', createdAt: time, inUse: true },
    { id: 'previous', label: 'Pararepo 0.1.2 · 先前归档', repoId: 'repo', createdAt: '2026-11-21T04:00:00Z', inUse: false },
  ],
}
const arrowGap = row => row.locator('.board-edge').evaluate(arrow => {
  const path = arrow.querySelector('path').getBBox()
  const right = new DOMPoint(path.x + path.width, path.y).matrixTransform(arrow.getScreenCTM()).x
  return window.innerWidth - right
})
const server = await preview({
  configFile: false, root: fileURLToPath(new URL('..', import.meta.url)),
  preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
})
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
  const page = await browser.newPage()
  await page.route('**/api/overview', route => route.fulfill({ json: snapshot }))
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('treeitem').filter({ hasText: snapshot.repos[0].name }).first().click()
  const panel = page.getByRole('region', { name: '发布和归档' })
  const long = panel.getByRole('button', { name: new RegExp(longTitle + '.*' + question) })
  const short = panel.getByRole('button', { name: /发布修复/ })
  const archive = panel.getByRole('button', { name: '查看归档 ' + snapshot.artifacts[0].label })
  const previous = panel.getByRole('button', { name: '查看归档 ' + snapshot.artifacts[1].label })
  const history = page.getByRole('region', { name: '历史需求' })
  const delivered = history.getByRole('button', { name: /恢复发布区单行排版.*已交付/ })
  const superseded = history.getByRole('button', { name: new RegExp(longHistoryTitle + '.*已由后续需求交付') })
  const historyGeometry = row => row.evaluate(title => {
    const item = title.closest('li')
    const bounds = el => el.getBoundingClientRect().toJSON()
    const status = item.querySelector('.pgn-democ__agent')
    return {
      height: bounds(item).height,
      title: bounds(title),
      date: bounds(item.querySelector('.pgn-democ__id')),
      status: bounds(status),
      time: bounds(item.querySelector('.pgn-democ__time')),
      statusVisible: getComputedStyle(status).display !== 'none',
      statusSingleLine: getComputedStyle(status).whiteSpace === 'nowrap',
    }
  })
  const development = page.getByRole('region', { name: '开发区', exact: true })
  const preparing = development.getByRole('button', { name: new RegExp(longTitle) })
  await preparing.waitFor()
  assert.equal(await long.count(), 0)
  release.releaseProgress = 'source_fixed'
  await page.reload()
  await page.getByRole('treeitem').filter({ hasText: snapshot.repos[0].name }).first().click()
  await long.waitFor()
  assert.equal(await preparing.count(), 0)
  assert.equal(await long.locator('small').textContent(), '来源已固定')
  assert.equal(await short.locator('small').textContent(), '待安装核验')
  assert.match(await long.locator('small').getAttribute('title'), new RegExp(question))

  const previewHeights = { 1160: 760, 1440: 1060, 1710: 1073 }
  for (const width of [1920, 1710, 1440, 1200, 1199, 1160, 991, 990, 800, 541, 540, 375, 320]) {
    await page.setViewportSize({ width, height: previewHeights[width] ?? 900 })
    await page.evaluate(() => document.fonts.ready)
    const layout = await page.locator('.board-panels').evaluate(grid => {
      const box = grid.getBoundingClientRect()
      const [development, latest, versions, history] =
        [...grid.querySelectorAll('.board-panel,.pgn-democ')].map(el => el.getBoundingClientRect().toJSON())
      return {
        columns: getComputedStyle(grid).gridTemplateColumns.split(' ').map(parseFloat),
        gridRight: box.right, development, latest, versions, history,
        historyRegion: grid.querySelector('.board-history').getBoundingClientRect().toJSON(),
        pageWidth: document.documentElement.scrollWidth, pageHeight: document.documentElement.scrollHeight,
      }
    })
    assert.equal(layout.pageWidth, width, `No horizontal scroll at ${width}px`)
    assert.equal(layout.pageHeight, page.viewportSize().height, `No viewport scroll at ${width}px`)
    assert.ok(layout.history.bottom <= layout.pageHeight && layout.history.top >= layout.development.bottom)
    if (width > 990) {
      assert.equal(layout.columns.length, 5)
      assert.equal(width - layout.gridRight, 20)
      const total = layout.columns.reduce((sum, column) => sum + column, 0)
      for (const [index, part] of [730, 46, 301, 43.86, 265.14].entries()) {
        assert.ok(Math.abs(layout.columns[index] - total * part / 1386) < 0.05)
      }
      assert.ok(Math.abs(layout.history.width - layout.columns[0] * 692 / 730) < 0.1)
      assert.equal(layout.history.x, layout.development.x)
      assert.equal(layout.development.bottom, layout.latest.bottom)
      assert.ok(layout.versions.bottom <= layout.development.bottom)
      assert.ok(Math.abs(await arrowGap(archive) - 48) < 2)
      assert.ok(Math.abs(await arrowGap(previous) - 48) < 2)
      if (width === 1710) {
        for (const [panel, expected] of [
          [layout.development, [304, 185, 730, 410]],
          [layout.latest, [1080, 185, 301, 410]],
          [layout.versions, [1424.86, 185, 265.14, 409.7]],
          [layout.historyRegion, [304, 657, 692, 391]],
          [layout.history, [304, 657, 692, 386]],
        ]) {
          for (const [index, property] of ['x', 'y', 'width', 'height'].entries()) {
            assert.ok(Math.abs(panel[property] - expected[index]) < 0.05, `${property}: ${panel[property]} vs ${expected[index]}`)
          }
        }
      }
    } else {
      assert.equal(layout.columns.length, width > 540 ? 2 : 1)
    }
    const deliveredRow = await historyGeometry(delivered)
    const supersededRow = await historyGeometry(superseded)
    assert.equal(supersededRow.height, 36)
    assert.equal(deliveredRow.height, 36)
    assert.equal(supersededRow.date.left, deliveredRow.date.left)
    assert.equal(supersededRow.time.left, deliveredRow.time.left)
    assert.ok(supersededRow.date.right < supersededRow.title.left)
    assert.ok(supersededRow.title.right <= supersededRow.time.left)
    assert.equal(supersededRow.statusVisible, width > 560)
    if (width > 560) {
      assert.ok(supersededRow.statusSingleLine)
      assert.equal(supersededRow.status.width, 104)
      assert.ok(supersededRow.title.right <= supersededRow.status.left)
      assert.ok(supersededRow.status.right < supersededRow.time.left)
    }
    for (const row of [long, short]) {
      const geometry = await row.evaluate(button => {
        const bounds = selector => button.querySelector(selector).getBoundingClientRect().toJSON()
        const title = button.querySelector('.board-text')
        const textStyle = getComputedStyle(title)
        return {
          height: button.getBoundingClientRect().height,
          title: bounds('.board-text'), status: bounds('small'),
          icon: bounds('svg'), arrow: bounds('.board-edge'),
          titleClipped: title.scrollWidth > title.clientWidth,
          singleLine: textStyle.whiteSpace === 'nowrap' && textStyle.textOverflow === 'ellipsis',
        }
      })
      assert.equal(geometry.height, 30, `Publishing row height at ${width}px`)
      assert.ok(geometry.title.right <= geometry.status.left && geometry.status.right <= geometry.arrow.left)
      assert.ok(geometry.icon.right <= geometry.title.left && Math.abs(geometry.icon.y + geometry.icon.height / 2 - geometry.arrow.y - geometry.arrow.height / 2) < 1)
      const centerY = box => box.y + box.height / 2
      assert.ok(Math.abs(centerY(geometry.title) - centerY(geometry.status)) < 0.1, `Publishing text centers at ${width}px`)
      assert.ok(geometry.singleLine)
      if (row === long && width === 1160) assert.ok(geometry.titleClipped)
    }
    const publishingIcon = await short.locator('svg').first().boundingBox()
    const publishingTitle = await short.locator('.board-text').boundingBox()
    for (const row of [archive, previous]) {
      const icon = await row.locator('svg').first().boundingBox()
      const label = await row.locator('.board-version-summary').boundingBox()
      const firstLineCenter = label.y + label.height / 2
      assert.equal(icon.x + icon.width / 2, publishingIcon.x + publishingIcon.width / 2, `Shared icon column at ${width}px`)
      assert.equal(label.x, publishingTitle.x, `Shared title column at ${width}px`)
      assert.ok(Math.abs(icon.y + icon.height / 2 - firstLineCenter) < 0.1)
      if (row === archive) {
        const badge = await row.locator('.board-using').boundingBox()
        assert.ok(Math.abs(badge.y + badge.height / 2 - firstLineCenter) < 0.1)
      }
      assert.equal((await row.boundingBox()).height, 30)
      assert.equal(await row.locator('.board-version-summary').evaluate(summary => {
        const style = getComputedStyle(summary)
        return style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis'
      }), true)
    }
    const titleBox = await archive.locator('.board-version-label').boundingBox()
    const dateBox = await archive.locator('time').boundingBox()
    assert.ok(dateBox.y < titleBox.y + titleBox.height && dateBox.y + dateBox.height > titleBox.y)
    const footer = await panel.locator('.board-publishing-list').boundingBox()
    assert.equal(Math.round((await archive.boundingBox()).y - footer.y - footer.height), 10)

    if (process.env.WORKBENCH_LAYOUT_SCREENSHOTS && previewHeights[width]) {
      await page.screenshot({ path: join(process.env.WORKBENCH_LAYOUT_SCREENSHOTS, `pararepo-workbench-${width}.png`) })
    }
  }

  await long.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('来源已固定', { exact: true }).waitFor()
  await dialog.getByText('等你确认：' + question, { exact: true }).waitFor()
  assert.equal(await dialog.getByText('修改中', { exact: true }).count(), 0)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  await page.setViewportSize({ width: 1440, height: 900 })
  const pager = history.getByRole('navigation', { name: '历史需求分页' })
  const historyRows = history.locator('.pgn-democ__rows')
  const range = pager.locator('.ui-pgnc__range')
  const previousPage = pager.getByRole('button', { name: '上一页' })
  const nextPage = pager.getByRole('button', { name: '下一页' })
  assert.equal(await history.locator('.pgn-democ__count').textContent(), '205')
  assert.equal(await historyRows.locator('li').count(), 25)
  assert.equal(await range.textContent(), '1–25 / 205')
  assert.equal(await previousPage.getAttribute('aria-disabled'), 'true')
  assert.equal(await pager.locator('.ui-pgnc__gap').count(), 1)
  const firstPage = pager.getByRole('button', { name: '第 1 页' })
  assert.equal(await firstPage.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0.06)')
  assert.equal(await firstPage.evaluate(el => el.getBoundingClientRect().height), 28)
  assert.equal(await historyRows.evaluate(el =>
    Math.abs(el.getBoundingClientRect().bottom - el.nextElementSibling.getBoundingClientRect().top) < 1), true)
  if (process.env.HISTORY_PAGINATION_SCREENSHOT) {
    await page.setViewportSize({ width: 1710, height: 900 })
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.activeElement?.blur())
    await history.screenshot({ path: process.env.HISTORY_PAGINATION_SCREENSHOT })
    await page.setViewportSize({ width: 1440, height: 900 })
  }

  await historyRows.evaluate(el => { el.scrollTop = 100 })
  await nextPage.click()
  assert.equal(await range.textContent(), '26–50 / 205')
  assert.equal(await historyRows.evaluate(el => el.scrollTop), 0)
  await pager.getByRole('button', { name: '第 9 页' }).press('Enter')
  assert.equal(await range.textContent(), '201–205 / 205')
  assert.equal(await nextPage.getAttribute('aria-disabled'), 'true')
  assert.equal(await historyRows.locator('li').count(), 5)
  assert.equal(await page.locator(':focus').getAttribute('aria-current'), 'page')
  await previousPage.click()
  assert.equal(await range.textContent(), '176–200 / 205')
  await pager.getByLabel('每页条数').selectOption('50')
  assert.equal(await range.textContent(), '151–200 / 205')
  assert.equal(await historyRows.locator('li').count(), 50)
  await firstPage.click()
  await delivered.press('Enter')
  await dialog.getByRole('heading', { name: /需求详情 · 恢复发布区单行排版/ }).waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await superseded.click()
  await dialog.getByRole('heading', { name: new RegExp('需求详情 · ' + longHistoryTitle) }).waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  if (process.env.RELEASE_SPACING_SCREENSHOT) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.activeElement?.blur())
    await panel.screenshot({ path: process.env.RELEASE_SPACING_SCREENSHOT })
  }
  snapshot.artifacts[0].inUse = false
  await page.setViewportSize({ width: 1710, height: 900 })
  await page.reload()
    await page.getByRole('treeitem').filter({ hasText: snapshot.repos[0].name }).first().click()
  assert.ok(Math.abs(await arrowGap(archive) - 48) < 2)
  const historyTask = snapshot.matrices.find(m => m.id === 'history')
  const developmentTask = snapshot.matrices.find(m => m.id === 'development')
  const archives = Array.from({length: 60}, (_, i) => ({
    ...snapshot.artifacts[1], id: 'archive-' + i, label: '历史归档 ' + i,
  }))
  const missing = Array.from({length: 60}, (_, i) => ({matrixId:'gap-' + i, revision:1, title:'未收录 ' + i}))
  let frame
  for (const count of [1, 60, 0]) {
    snapshot.matrices = [historyTask, ...Array.from({ length: count }, (_, i) => ({
      ...developmentTask, id: 'development-' + i, title: '调整工作台布局 ' + (i + 1),
    }))]
    snapshot.repos[0].versionDiff = { missing: missing.slice(0,count), unknown: [] }
    snapshot.artifacts = archives.slice(0,count)
    await page.reload()
    await page.getByRole('treeitem').filter({ hasText: snapshot.repos[0].name }).first().click()
    await page.getByRole('heading', { name: '历史需求' }).waitFor()
    const regions = page.locator('.board-panel,.pgn-democ')
    const bounds = await regions.evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()))
    if (frame) assert.deepEqual(bounds, frame, `Regions are stable with ${count} rows`)
    frame = bounds
    assert.equal(await panel.locator('.board-version').count(),count)
    assert.equal(await panel.getByRole('button',{name:/另 .*个归档|收起归档/}).count(),0)
    if (count === 0) await page.getByText('暂无进行中需求').waitFor()
    if (count > 1) {
      const lists = page.locator('.board-panel-body')
      for (let i = 0; i < 3; i++) {
        const offsets = await lists.evaluateAll((els,index) => {
          els[index].scrollTop = els[index].scrollHeight
          return els.map(el => el.scrollTop)
        }, i)
        assert.ok(offsets[i] > 0)
        assert.ok(offsets.slice(i+1).every(offset => offset === 0))
      }
      const tail = panel.getByRole('button',{name:'查看归档 历史归档 59'})
      await tail.click()
      await dialog.waitFor()
      await page.keyboard.press('Escape')
      assert.deepEqual(await regions.evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON())), frame)
    }
  }
  console.log('Verified fluid workbench layout at 320–1920px, history card geometry, page changes, page sizes, focus and details.')
} finally {
  await browser?.close()
  await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()))
}
