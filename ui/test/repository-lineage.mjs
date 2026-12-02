import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright-core'
import {preview} from 'vite'

const at = new Date().toISOString()
const repo = id => ({id,name:id,trustedHead:'external',observedHead:'external',versionDiff:null})
const origin = {kind:'commit',oid:'base'}
const batch = {seq:5,at,kind:'batch',head:'merged',previous:'base',
  members:['a','b'].map(matrixId => ({matrixId,title:'需求 '+matrixId,revision:1,
    origin,requestId:'request-'+matrixId,candidateOid:'source-'+matrixId,integrationEvidenceId:'proof'}))}
const external = {seq:6,at,kind:'external',head:'external',previous:'merged',externalEvidenceId:'external-proof',members:[]}
const clock = minute => new Date(Date.UTC(2026,10,27,1,minute)).toISOString()
const candidate = '1'.repeat(40), baseOid = '0'.repeat(40), resolution = 'a'.repeat(40)
const tasks = [
  {matrixId:'details',title:'工作台 · 详情卡片',head:resolution,accept:20},
  {matrixId:'history',title:'替换历史需求列表的分页控件',module:'工作台',displayName:'历史需求分页',head:'b'.repeat(40),accept:23},
  {matrixId:'design',title:'设计 · 界面状态同步',head:'c'.repeat(40),accept:25},
]
function engineeringPage(older) {
  const earlier = {matrixId:'early',title:'文档 · 索引整理',head:'d'.repeat(40),accept:-45}
  const members = older ? [earlier] : tasks
  const batches = members.map(({matrixId,title,module,displayName,accept,head},i) => {
    const previous = older ? baseOid : (members[i-1] ?? earlier).head
    return {seq:older ? 1 : 12+i,at:clock(accept),kind:'batch',head,previous,members:[{
      matrixId,title,module,displayName,revision:1,requestId:'request-'+matrixId,origin:{kind:'commit',oid:baseOid},candidateOid:candidate,
      integrationEvidenceId:'verified-'+matrixId,...(matrixId === 'details' && {resolutionOid:resolution}),
    }]}
  }).reverse()
  const timeline = members.flatMap(({matrixId,accept,head},i) => {
    const requestId = 'request-'+matrixId
    const base = {matrixId,revision:1,requestId,candidateOid:candidate}
    return [
      {...base,id:matrixId+'-queue',at:clock(accept-15+i),until:clock(accept-4),stage:'queue',action:'送验入队，等待接收'},
      ...(matrixId === 'details' ? [{...base,id:'conflict',at:clock(accept-4),until:clock(accept-1),
        stage:'conflict',action:'集成因合并冲突受阻',baseOid}] : []),
      {...base,id:matrixId+'-accepted',at:clock(accept),stage:'accepted',action:'仓库接收',
        acceptedOid:head,evidenceId:'verified-'+matrixId},
    ]
  })
  return {repoId:'Timeline',observedAt:clock(30),trustedHead:tasks.at(-1).head,batches,active:[],timeline,nextBefore:older ? null : 12}
}
const overview = {repos:[repo('Web'),repo('API'),repo('Timeline')],matrices:[],queue:[],artifacts:[]}
const server = await preview({configFile:false,root:fileURLToPath(new URL('..',import.meta.url)),
  preview:{host:'127.0.0.1',port:0},logLevel:'error'})
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'})
  const page = await browser.newPage({viewport:{width:390,height:844}})
  await page.route('**/api/overview', route => route.fulfill({json:overview}))
  await page.route('**/api/repositories/**', route => {
    const url = new URL(route.request().url())
    if (url.pathname.includes('/Timeline/')) return route.fulfill({json:engineeringPage(url.searchParams.has('before'))})
    if (url.pathname.includes('/API/')) return route.fulfill({status:404})
    return route.fulfill({json:url.searchParams.has('before')
      ? {repoId:'Web',observedAt:at,batches:[{seq:1,at,kind:'initial',head:'base',previous:null,members:[]}],active:[],nextBefore:null}
      : {repoId:'Web',observedAt:at,trustedHead:'external',nextBefore:5,batches:[external,batch],active:[
        {matrixId:'pending',title:'待接收需求',revision:2,origin,stage:'integrating',submittedOid:'pending-commit',receiptPending:true,request:{state:'claimed',candidateOid:'pending-commit',resolutionOid:'resolved-commit'}},
      ]}})
  })
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('treeitem').filter({hasText:'Web'}).click()
  await page.getByRole('tab',{name:'流转图'}).press('Enter')
  const graph = page.getByRole('region',{name:'任务流转'})
  const detail = graph.getByRole('region',{name:'源码接收详情'})
  await detail.getByText('核验外部更新',{exact:true}).waitFor()
  await detail.getByText('external',{exact:true}).waitFor()
  assert.equal(await detail.getByText('source-a',{exact:true}).count(),0)
  await detail.getByRole('button',{name:'查看核验证据'}).click()
  await detail.getByText('external-',{exact:true}).waitFor()
  const batchLink = graph.getByRole('button',{name:/接收 2 项需求/})
  await batchLink.click()
  await detail.getByText('source-a',{exact:true}).waitFor()
  await detail.getByText('source-b',{exact:true}).waitFor()
  assert.equal(await detail.getByText('从接收前提交分出',{exact:true}).count(),1)
  assert.equal(await detail.getByText('合并后',{exact:true}).count(),0)
  await detail.getByText('接收后',{exact:false}).first().waitFor()
  assert.equal(await detail.getByText('pending-c',{exact:true}).count(),0)
  const toggle = detail.getByRole('button',{name:'验证与冲突解决'})
  async function checkBackground(token) {
    const colors = await toggle.evaluate(async (node, token) => {
      await Promise.all(node.getAnimations().map(animation => animation.finished))
      const style = getComputedStyle(node)
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.fillStyle = style.backgroundColor
      const actual = ctx.fillStyle
      ctx.fillStyle = style.getPropertyValue(token).trim()
      return [actual, ctx.fillStyle]
    }, token)
    assert.equal(colors[0], colors[1], token)
  }
  await checkBackground('--surface')
  await toggle.hover()
  await checkBackground('--line')
  await toggle.click()
  await detail.getByText('proof',{exact:true}).first().waitFor()
  await batchLink.hover()
  await checkBackground('--soft')
  await toggle.hover()
  await checkBackground('--line')
  await batchLink.hover()
  await toggle.press('Enter')
  assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  assert.equal(await toggle.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none'),true)
  await checkBackground('--surface')
  await graph.getByRole('button',{name:/待确认接收的提交/}).click()
  await graph.getByText('pending-c',{exact:true}).waitFor()
  await graph.getByText('resolved-',{exact:true}).waitFor()
  await graph.getByRole('button',{name:'加载更早记录'}).click()
  const initial = graph.getByRole('button',{name:/初始可信来源/})
  await initial.waitFor()
  await initial.click()
  await detail.getByText('登记提交',{exact:false}).first().waitFor()
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  await page.getByRole('treeitem').filter({hasText:'API'}).click()
  await page.getByRole('tab',{name:'流转图'}).click()
  await graph.getByText('当前仓库暂未提供流转记录').waitFor()
  assert.equal(await batchLink.count(),0)

  await page.setViewportSize({width:1280,height:820})
  await page.getByRole('treeitem').filter({hasText:'Timeline'}).click()
  await page.getByRole('tab',{name:'流转图'}).click()
  const timelineChart = graph.getByRole('region',{name:'仓库工程流转图'})
  await timelineChart.waitFor()
  assert.equal(/\bT[1-4]\b/.test(await timelineChart.innerText()),false)
  const chips = timelineChart.getByRole('group',{name:'按任务定位'}).getByRole('button')
  const paints = await chips.evaluateAll(buttons => buttons.map(button => {
    const css = getComputedStyle(button)
    return {fill:css.backgroundColor, border:css.borderTopWidth}
  }))
  assert.equal(paints.length,3)
  assert(paints.every(paint=>paint.border==='1px' && paint.fill==='rgb(243, 241, 236)'))
  const searchButton = timelineChart.getByRole('button',{name:'搜索任务或模块'})
  await searchButton.click()
  const search = timelineChart.getByRole('searchbox',{name:'搜索任务名称或模块'})
  const filters = timelineChart.getByRole('group',{name:'筛选所属模块'})
  await filters.getByRole('button',{name:'工作台',exact:true}).click()
  const results = timelineChart.getByRole('list',{name:'匹配任务'}).getByRole('button')
  await results.nth(1).waitFor()
  assert.equal(await results.count(),2)
  await search.fill('历史需求分页')
  await results.filter({hasText:'历史需求分页'}).click()
  const viewport = timelineChart.getByRole('region',{name:'工程节点时间轴'})
  assert(await viewport.isVisible())
  assert.equal(await timelineChart.getByRole('button',{name:'按步骤展开',exact:true}).count(),0)
  const nodeDetail = timelineChart.getByRole('region',{name:'选中节点详情'})
  await nodeDetail.getByText('替换历史需求列表的分页控件',{exact:true}).waitFor()
  const conflict = timelineChart.getByRole('button',{name:/详情卡片.*合并冲突/})
  await conflict.click()
  assert((await nodeDetail.innerText()).includes(candidate.slice(0,8)))

  await page.setViewportSize({width:390,height:500})
  await timelineChart.getByRole('button',{name:'放大时间轴'}).click()
  const corner = viewport.getByText('工程节点',{exact:true})
  await viewport.evaluate(node=>node.scrollTo(0,0))
  const beforeScroll = await corner.boundingBox()
  const moved = await viewport.evaluate(node=>{
    node.scrollTo(120,90)
    return [node.scrollLeft,node.scrollTop]
  })
  assert(moved.every(value=>value>0))
  const afterScroll = await corner.boundingBox()
  assert(Math.abs(afterScroll.x-beforeScroll.x)<1 && Math.abs(afterScroll.y-beforeScroll.y)<1)
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  await timelineChart.getByRole('button',{name:'返回全景'}).click()
  await timelineChart.getByRole('button',{name:'回放流转'}).click()
  await timelineChart.getByRole('button',{name:'结束回放'}).click()
  await graph.getByRole('button',{name:'加载更早记录'}).click()
  await searchButton.click()
  await search.fill('索引整理')
  await results.filter({hasText:'索引整理'}).click()
  assert(await viewport.isVisible())
  await nodeDetail.getByText(/索引整理/).first().waitFor()
  await nodeDetail.getByRole('button',{name:'查看接收记录'}).click()
  await detail.getByText('ddddddddd',{exact:true}).waitFor()
  await page.getByRole('treeitem').filter({hasText:'API'}).click()
  await page.getByRole('tab',{name:'流转图'}).click()
  await graph.getByText('当前仓库暂未提供流转记录').waitFor()
  assert.equal(await timelineChart.count(),0)

  // A wide content area mounts before its measured width is applied. The
  // initial lens must still land on recent activity when animations are off.
  const days = engineeringPage(false)
  days.batches.push({seq:1,at:clock(-3*24*60),kind:'initial',head:baseOid,previous:null,members:[]})
  await page.route('**/api/repositories/Timeline/lineage', route=>route.fulfill({json:days}))
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.setViewportSize({width:1512,height:982})
  await page.getByRole('treeitem').filter({hasText:'Timeline'}).click()
  await page.getByRole('tab',{name:'流转图'}).click()
  await chips.first().waitFor()
  await page.waitForFunction(()=>{
    const viewport=document.querySelector('.et-viewport')
    if (!viewport) return false
    const left=viewport.querySelector('.et-corner').getBoundingClientRect().right
    const right=viewport.getBoundingClientRect().right
    return [...viewport.querySelectorAll('[data-node-key]')].some(node=>{
      const bounds=node.getBoundingClientRect()
      return bounds.right>left && bounds.x<right
    })
  },null,{timeout:5_000})
} finally {
  await browser?.close()
  server.httpServer.close()
}
