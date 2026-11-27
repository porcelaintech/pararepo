import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// Replay the two independent requirements visible in the same Codex conversation.
const observedAt = '2026-11-21T16:02:24Z'
const question = '是否将修复验证环境也纳入范围？'
const check = '浏览器检查未能启动 npm'
const task = {
  id: 'alignment', title: '校正 Figma 工作台图标与文字对齐', goal: '', executor: 'codex',
  target: 'repo_accepted', revision: 2, repoIds: ['repo'], stage: 'blocked',
  createdAt: observedAt, updatedAt: observedAt, acceptedSources: {}, dependencies: [],
  reason: check, lastFailure: { phase: 'validating', reason: check, at: '2026-11-21T15:56:57Z' },
  activity: { state: 'awaiting_user', question, observedAt: '2026-11-21T15:58:56Z' },
}
const details = {
  ...task, id: 'details', title: '直接使用 ReUI 组件重做工作台点击详情', stage: 'developing',
  reason: null, lastFailure: null, activity: { state: 'unknown', cause: 'stale', observedAt, startedAt: observedAt },
}
const snapshot = {
  repos: [{ id: 'repo', name: 'pararepo', observedHead: null, trustedHead: null, versionDiff: null }],
  matrices: [task, details], queue: [], artifacts: [],
}
const server = await preview({
  configFile: false, root: fileURLToPath(new URL('..', import.meta.url)),
  preview: {host: '127.0.0.1', port: 0}, logLevel: 'error',
})
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {channel: 'chrome'})
  const page = await browser.newPage({viewport: {width: 1440, height: 900}})
  let connected = true
  await page.route('**/api/overview', route => connected ? route.fulfill({json: snapshot}) : route.abort())
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('treeitem').filter({ hasText: snapshot.repos[0].name }).first().click()
  const row = title => page.getByRole('region', {name: '开发区需求列表'}).getByRole('button', {name: new RegExp(title)})
  const waiting = row(task.title)
  const other = row(details.title)
  await waiting.waitFor()
  assert.match(await waiting.innerText(), /Codex · 等你确认 · 验证待处理/)
  assert.ok((await waiting.getAttribute('aria-label')).includes(question))
  const marker = waiting.locator('.board-marker.is-waiting')
  const station = waiting.locator('.board-station').nth(2)
  const box = await marker.boundingBox()
  assert.ok(Math.abs(box.x + box.width / 2 - (await station.boundingBox()).x) < 1)
  await waiting.focus()
  await waiting.hover()
  assert.equal((await waiting.locator('.board-track').innerText()).trim(), '')
  assert.equal(await waiting.locator('.board-work-name small').count(), 1)
  assert.match(await other.innerText(), /最近活动已过期，运行待核实/)
  await waiting.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText(check, {exact: false}).waitFor()
  assert.ok((await dialog.innerText()).includes(question))
  await page.keyboard.press('Escape')
  await other.click()
  assert.match(await dialog.innerText(), /截至最近观测，不足 1 分钟/)
  await page.keyboard.press('Escape')

  details.activity = {state: 'working', observedAt: new Date().toISOString(), startedAt: observedAt}
  await other.getByText('Codex · 修改中').waitFor()
  assert.equal(await other.locator('.is-active').count(), 1)
  connected = false
  await other.getByText('Codex · 连接中断，运行待核实').waitFor()
  assert.equal(await other.locator('.is-active').count(), 0)
  assert.match(await waiting.innerText(), /等你确认/)
  assert.equal(await page.getByText('执行受阻', {exact: false}).count(), 0)
  connected = true
  const working = {state:'working', observedAt:new Date().toISOString()}
  const queued = {...details, id:'queued', title:'更新欢迎语', stage:'waiting', activity:working}
  const integrating = {...details, id:'claimed', title:'合并本次修改', stage:'integrating',
    activity:{state:'idle', observedAt}, verifyingRepoIds:['repo']}
  const validating = {...details, id:'validating', title:'验证更新后的欢迎语', stage:'validating',
    activity:working, verifyingRepoIds:['repo']}
  const long = {...details, id:'long', title:'检查很长的需求名称'.repeat(12),
    activity:{state:'unknown', cause:'stale', observedAt}}
  const history = {...details, id:'history', title:'历史需求示例', stage:'delivered'}
  snapshot.matrices.push(queued,integrating,validating,long,history)
  snapshot.queue.push(...[queued,integrating].map((m,i)=>({
    id:'req-'+m.id, matrixId:m.id, repoId:'repo', state:i?'claimed':'queued',
    sequence:i+1, eligiblePosition:i?null:1, resources:[], reason:null,
  })))
  await page.getByRole('button',{name:'重试'}).click()
  await row(queued.title).waitFor()
  const activeMarkers = page.getByRole('region', {name:'开发区需求列表'}).locator('.board-marker.is-active')
  assert.equal(await activeMarkers.count(),3)
  assert.equal(await row(queued.title).locator('.is-active').count(),0)
  details.activity = {state:'idle', observedAt:new Date().toISOString()}
  await other.getByText('Codex · 本轮执行已结束').waitFor()
  assert.equal(await activeMarkers.count(),2)
  assert.equal(await row(integrating.title).locator('.is-active').count(),1)
  assert.equal(await row(validating.title).locator('.is-active').count(),1)
  for (const [task, caption] of [[queued,'Codex · 候补第 1 位'],[integrating,'Codex · 整合中'],[validating,'Codex · 验证中']]) {
    const button=row(task.title)
    for (const interaction of ['hover','focus']) {
      await button[interaction]()
      assert.equal(await button.locator('small').innerText(),caption)
      assert.equal((await button.locator('.board-track').textContent()).trim(),'')
      assert.equal(await button.locator('small[title], .board-track [title]').count(),0)
    }
  }
  for (const width of [1440,1200,1199,1024,991,990,800,768,541,540,390,320]) {
    await page.setViewportSize({width,height:900})
    await page.evaluate(()=>document.fonts.ready)
    const overlaps=await page.evaluate(()=>{
      const failures=[]
      const box=el=>el.getBoundingClientRect()
      const disjoint=(a,b)=>a.right<=b.left+.5 || b.right<=a.left+.5 || a.bottom<=b.top+.5 || b.bottom<=a.top+.5
      const sections=[...document.querySelectorAll('.board-panel,.board-history')].map(box)
      for (const [i,section] of sections.entries())
        if (sections.slice(i+1).some(other=>!disjoint(section,other))) failures.push('panels')
      const rows=[...document.querySelectorAll('.board-rail-row')]
      for (const [i,row] of rows.entries()) {
        const text=box(row.querySelector('.board-work-name small')), track=box(row.querySelector('.board-track'))
        if (text.right + 8 > track.left || text.bottom > box(row).bottom + .5) failures.push('caption')
        if (rows[i+1] && box(row).bottom > box(rows[i+1]).top+.5) failures.push('rows')
      }
      const headings=[...document.querySelectorAll('.board-rail-head span')].map(el=>{
        const range=document.createRange()
        range.selectNodeContents(el)
        return range.getBoundingClientRect()
      })
      if (headings.some((r,i)=>i>0 && !disjoint(headings[i-1],r))) failures.push('headings')
      if (document.documentElement.scrollWidth>innerWidth) failures.push('viewport')
      return failures
    })
    assert.deepEqual(overlaps,[],'Overlap at '+width+'px')
  }
  console.log('Verified simultaneous activity markers, independent completion, workflow and offline states, and layout at 12 widths.')
} finally {
  await browser?.close()
  await server.close()
}
