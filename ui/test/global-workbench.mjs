import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const at = new Date().toISOString()
const repo = (id, name) => ({id, name, trustedHead: null, observedHead: null, versionDiff: null})
const task = (id, title, repoIds, stage, extra = {}) => ({
  id, title, goal: title, revision: 1, repoIds, stage, target: 'repo_accepted',
  createdAt: at, updatedAt: at, dependencies: [], acceptedSources: {}, ...extra,
})
const snapshot = {
  repos: [repo('web', 'Web'), repo('service', 'API')],
  matrices: [
    task('editing', '账单搜索', ['web'], 'developing', {
      goal: '按月份搜索账单记录', executor: 'codex', activity: {state: 'working', observedAt: at},
      dependencies: [{producerId:'queue', revision:1, outputKey:'login', qualification:'fixed_file'}],
    }),
    task('cross', '导出校验', ['web','service'], 'partial', {verifyingRepoIds: ['web','service']}),
    task('queued-later', '设置修复', ['web'], 'waiting'),
    task('pending-verification', '校正输出', ['service'], 'validating', {submissionProgress: {service:'source_fixed'}}),
    task('other', '发布确认', ['service'], 'integrating', {target:'release',releaseProgress:'published',
      activity:{state:'awaiting_user',observedAt:at,question:'是否发布？',waitId:'release-confirmation'}}),
    task('queue', '登录修复', ['web'], 'waiting', {activity: {state: 'working', observedAt: at}}),
    task('claimed', '权限校验', ['service'], 'integrating'),
  ],
  queue: [
    {id: 'late', matrixId: 'queued-later', revision: 1, repoId: 'web', sequence: 4, state: 'queued', eligiblePosition: 2},
    {id: 'q', matrixId: 'queue', revision: 1, repoId: 'web', sequence: 1, state: 'queued', eligiblePosition: 1, reason:'等待仓库接收锁'},
    {id: 'c', matrixId: 'claimed', revision: 1, repoId: 'service', sequence: 2, state: 'claimed'},
  ],
  artifacts: [],
}
const server = await preview({configFile: false, root: fileURLToPath(new URL('..', import.meta.url)),
  preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error'})
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {channel: 'chrome'})
  const page = await browser.newPage({viewport: {width: 1440, height: 900}})
  let online = true
  await page.route('**/api/overview', route => route.fulfill({json: {...snapshot, offline: !online}}))
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('heading', {name: '全部仓库'}).waitFor()
  const board = page.getByRole('region', {name: '跨仓任务'})
  const live = board.getByRole('list', {name: '正在执行', exact: true})
  await live.waitFor()
  assert.equal(await live.getByRole('button').count(), 2)
  const cross = live.getByRole('button', {name: /导出校验.*Web.*API/})
  await cross.waitFor()
  assert.equal(await cross.locator('small').textContent(), 'Web、API')
  assert.equal(await cross.locator('.board-marker.is-active').count(), 1)
  assert.equal(await board.locator('.board-rail-head').count(), 1)
  assert.deepEqual(await board.locator('.board-rail-head span').allTextContents(), ['需求','规划','修改','验证','接收'])
  assert.equal(await board.getByRole('button', {name: /导出校验/}).count(), 1)
  const queue = board.getByRole('region', {name:'Web',exact:true})
  assert.deepEqual((await queue.getByRole('button', {name: /候补第/}).allTextContents()).map(text => text.slice(0,4)),
    ['登录修复','设置修复'])
  const queued = queue.getByRole('button', {name: /登录修复.*候补第 1 位/})
  assert.equal(await queued.locator('small').textContent(), '第 1 位')
  assert.equal(await queued.locator('.board-marker.is-waiting').count(), 1)
  const claim = board.getByRole('button', {name: /权限校验.*执行待核实/})
  assert.equal(await claim.innerText(), '权限校验')
  assert.equal(await claim.locator('.board-marker.is-unconfirmed').count(), 1)
  const verification = board.getByRole('button', {name: /校正输出.*待验证/})
  assert.equal(await verification.innerText(), '校正输出')
  assert.equal(await verification.locator('.board-marker.is-waiting').count(), 1)
  assert.equal(await live.getByRole('button', {name: /校正输出|登录修复/}).count(), 0)
  async function checkHover(button) {
    const background = () => button.evaluate(async node => {
      await Promise.all(node.getAnimations().map(animation => animation.finished))
      return getComputedStyle(node).backgroundColor
    })
    const title = page.getByRole('heading', {level: 1})
    await title.hover()
    const idle = await background()
    await button.hover()
    const hovered = await background()
    const rgb = color => color.match(/\d+/g).slice(0, 3).map(Number)
    const idleChannels = rgb(idle)
    assert.ok(rgb(hovered).every((channel, index) => channel < idleChannels[index]),
      `Expected hover to darken the button background: ${idle} → ${hovered}`)
    await title.hover()
    assert.equal(await background(), idle)
  }
  assert.equal(await board.getByRole('button', {name:/发布确认/}).count(),0)
  const answers = board.getByRole('button', {name:'等你确认 1',exact:true})
  const pending = board.getByRole('button', {name:'其他待处理需求',exact:true})
  await answers.hover()
  assert.deepEqual(await answers.evaluate(async node => {
    await Promise.all(node.getAnimations().map(animation => animation.finished))
    const style = getComputedStyle(node)
    return [style.color, style.backgroundColor, style.textDecorationThickness]
  }), ['rgb(68, 89, 65)', 'rgb(243, 241, 236)', '2px'])
  await checkHover(pending)
  await answers.click()
  const back = board.getByRole('button', {name:'返回总览',exact:true})
  assert.equal(await back.getAttribute('aria-pressed'), 'true')
  assert.equal(await back.evaluate(async node => {
    await Promise.all(node.getAnimations().map(animation => animation.finished))
    return getComputedStyle(node).color
  }), 'rgb(60, 58, 54)')
  assert.equal(await live.count(), 0)
  await board.getByRole('button', {name:/发布确认/}).waitFor()
  await checkHover(back)
  await back.click()
  assert.equal(await answers.getAttribute('aria-pressed'), 'false')
  assert.equal(await pending.getAttribute('aria-expanded'), 'false')
  await pending.click()
  assert.equal(await pending.getAttribute('aria-expanded'), 'true')
  await checkHover(pending)
  await pending.press('Enter')
  assert.equal(await pending.getAttribute('aria-expanded'), 'false')
  await pending.press('Enter')
  await board.getByRole('button', {name:/发布确认/}).waitFor()
  const summaryTask = live.getByRole('button', {name: /账单搜索/})
  const typography = node => {
    const s = getComputedStyle(node)
    return [s.fontFamily,s.fontSize,s.fontWeight,s.lineHeight]
  }
  const overviewStyle = await summaryTask.locator('.board-text').evaluate(typography)
  assert.equal(await summaryTask.locator('small').textContent(),'Web')
  assert.equal(await summaryTask.locator('.board-station').count(),4)
  const overviewPosition = await summaryTask.locator('.board-marker').evaluate(dot => dot.style.left)
  const allNav = page.getByRole('button', {name:'全部仓库',exact:true})
  assert.equal(await allNav.evaluate(node => getComputedStyle(node).backgroundColor),'rgb(217, 215, 210)')
  assert.equal(await allNav.getAttribute('data-slot'),'button')
  assert.equal(await allNav.evaluate(node => getComputedStyle(node).borderTopColor),'rgba(0, 0, 0, 0)')
  await queued.press('Enter')
  const dialog = page.getByRole('dialog')
  await dialog.getByText('等待仓库接收锁',{exact:true}).waitFor()
  assert.equal(await dialog.getByText('登录修复',{exact:true}).count(),1)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await summaryTask.press('Enter')
  await dialog.getByText('按月份搜索账单记录',{exact:true}).waitFor()
  assert.equal(await page.locator('.bdg-dialog:visible').count(),1)
  assert.equal(await dialog.locator('[data-slot=frame], [data-slot=card], [role=dialog]').count(),0)
  assert.equal(await page.locator('.bdg-dialog').evaluate(node => getComputedStyle(node).backgroundColor),'rgb(243, 241, 236)')
  assert.equal(await page.locator('.app-header').evaluate(node => getComputedStyle(node).backgroundColor),'rgb(217, 215, 210)')
  for (const [width,height] of [[320,340],[1440,900]]) {
    await page.setViewportSize({width,height})
    const box = await dialog.boundingBox()
    assert.ok(Math.abs(box.x + box.width / 2 - width / 2) <= 1)
    assert.ok(Math.abs(box.y + box.height / 2 - height / 2) <= 1)
    assert.ok(box.x >= 15 && box.y >= 15)
    if (width === 320) {
      const header = dialog.locator('header')
      const position = await header.boundingBox()
      assert.ok(await dialog.locator('.bdg-body').evaluate(node => {
        node.scrollTop = node.scrollHeight
        return node.scrollTop > 0 && node.clientWidth >= node.scrollWidth
      }))
      assert.deepEqual(await header.boundingBox(),position)
    }
  }
  assert.equal(await dialog.getByText('账单搜索',{exact:true}).count(),0)
  const heading = dialog.getByRole('heading',{name:'需求详情 · 账单搜索'})
  await heading.and(page.locator(':focus')).waitFor()
  await dialog.getByRole('button',{name:'登录修复'}).press('Enter')
  await dialog.getByRole('heading',{name:'需求详情 · 登录修复'}).waitFor()
  await dialog.getByRole('button',{name:'返回上一项'}).press('Enter')
  await heading.and(page.locator(':focus')).waitFor()
  await dialog.getByRole('button',{name:'关闭详情'}).click()
  await dialog.waitFor({state:'hidden'})
  await summaryTask.and(page.locator(':focus')).waitFor()
  await board.getByRole('button', {name: 'Web', exact: true}).click()
  const single = page.getByRole('region', {name: '开发区需求列表'})
  const workbenchStyle = await single.getByRole('button',{name:/账单搜索/}).locator('.board-text').evaluate(typography)
  assert.deepEqual(overviewStyle,workbenchStyle)
  assert.equal(overviewPosition,await single.getByRole('button',{name:/账单搜索/})
    .locator('.board-marker').evaluate(dot => dot.style.left))
  assert.equal(await page.getByRole('tab',{name:'工作台'}).getAttribute('aria-selected'),'true')
  await checkHover(allNav)
  await allNav.click()
  await page.getByRole('heading', {name: '全部仓库', exact: true}).waitFor()
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:844})
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    const labels = await board.locator('.board-rail-head span').evaluateAll(nodes=>nodes.map(node=>{
      const text = document.createRange()
      text.selectNodeContents(node)
      return text.getBoundingClientRect().toJSON()
    }))
    assert.ok(labels.every((rect,index)=>index===0 || rect.left>=labels[index-1].right))
  }
  online = false
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await board.getByRole('heading', {name: '执行状态待核实'}).waitFor()
  assert.equal(await live.count(), 0)
  assert.equal(await board.locator('.board-marker.is-active').count(),0)
} finally {
  await browser?.close()
  server.httpServer.close()
}
