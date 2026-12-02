// The four paths and time intervals used to approve the repository flow chart.
// Render them through the ordinary repository tab, with the same slot geometry
// as the design. These are controlled fixture times, not historical timings.
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright-core'
import {preview} from 'vite'

const stages = ['origin','candidate','verification','queue','baseline','merge','conflict','integration','publication','receipt']
const labels=['绑定源码起点','固定送验提交','验证送验提交','等待接收','刷新接收基线','试合并到主线','解决合并冲突','验证集成结果','更新仓库主线','核对接收回执']
const paper = 'rgb(243, 241, 236)', paperSoft = 'rgb(237, 235, 230)'
const paperEdge = 'rgb(109, 108, 103)', sage = 'rgb(68, 89, 65)'
const tasks = [
  {id:'details',revision:2,module:'工作台',name:'详情卡片',title:'统一工作台详情与操作居中单层卡片',
    sent:'992786b90e74c3417fb1aa6697830f1a43daebd3',received:'36208e6bcc13d3122fd5aa943c255e111c4f590e',
    origin:'f9437eb03cd2f2060b3ba19787c605c88934efe5',previous:'8d1de6f2b5fca83b33dea52acfbf4a5c015c39bd',proof:'aef0118a',
    spans:[[0,2,6],[1,6,11],[2,11,15],[3,15,23],[4,23,27],[5,27,32],[6,32,37],[7,37,41],[8,41,44],[9,44,48]]},
  {id:'design',revision:4,module:'设计',name:'Figma 界面同步',title:'同步工作台全部界面状态到唯一权威 Figma 页面',
    sent:'e6362d3cfacbdf3171ad521e3230cdd8563b6dc8',received:'6febfd22cef8e1c3524e718be43f85817d3d316e',
    origin:'f9437eb03cd2f2060b3ba19787c605c88934efe5',previous:'0b93f0583c72e4ee284ebef770a436b718a096b8',proof:'242776c8',
    spans:[[0,0,4],[1,4,8],[2,8,12],[3,12,16],[4,16,19],[5,19,24],[7,24,28],[8,28,31],[9,31,35]]},
  {id:'changes',revision:1,module:'仓库接收',name:'未提交改动修复',title:'排查并修复未提交改动遗留机制',
    sent:'cc21a805291e54fa2bf940ebfe69b709588b0ab2',received:'8d1de6f2b5fca83b33dea52acfbf4a5c015c39bd',
    origin:'f9437eb03cd2f2060b3ba19787c605c88934efe5',previous:'6febfd22cef8e1c3524e718be43f85817d3d316e',proof:'d6ba6e42',
    spans:[[0,1,5],[1,5,9],[2,9,13],[3,13,25],[5,25,29],[6,29,33],[7,33,37],[8,37,40],[9,40,45]]},
  {id:'history',revision:2,module:'工作台',name:'历史需求分页',title:'用 Affect UI Pagination 替换历史需求',
    sent:'b1a0063bea9a386dcf62d9f459b2fdb651b6eefa',received:'b1a0063bea9a386dcf62d9f459b2fdb651b6eefa',
    origin:'a4fe14bdcab3d321aa7a39a213eaaf548ead8cbf',previous:'a4fe14bdcab3d321aa7a39a213eaaf548ead8cbf',proof:'0fb53156',
    spans:[[0,24,28],[1,28,32],[2,32,35],[3,35,38],[5,38,41],[7,41,44],[8,44,47],[9,47,50]]},
]
const clock = minute => new Date(Date.UTC(2026,10,27,1,minute)).toISOString()
const overview={repos:['app','garch-300-300-300-i…','Lote','pararepo','.codex'].map(name=>({
  id:name,name,observedHead:'head',trustedHead:'head',versionDiff:null,
})),matrices:[],queue:[],artifacts:[]}
const batches=[], timeline=[]
for(const [index,task] of tasks.entries()){
  const identity={matrixId:task.id,revision:task.revision,requestId:'req-'+task.id}
  const acceptedOid=task.received, candidateOid=task.sent
  const end=task.spans.at(-1)[2], seq=10+index, conflict=task.spans.some(([row])=>row===6)
  const member={...identity,title:task.title,displayName:task.name,module:task.module,
    compactName:task.name==='Figma 界面同步'?'界面同步':task.name==='未提交改动修复'?'改动修复':task.name==='历史需求分页'?'历史分页':task.name,
    colorIndex:index,origin:{kind:'commit',oid:task.origin},candidateOid,integrationEvidenceId:task.proof,...(conflict&&{resolutionOid:acceptedOid})}
  batches.push({seq,at:clock(end),kind:'batch',head:acceptedOid,previous:task.previous,members:[member]})
  for(const [row,start,finish] of task.spans){
    timeline.push({...identity,id:task.id+'-'+row,stage:stages[row],action:labels[row],at:clock(start),until:clock(finish),
      ...(row===1||row===2?{candidateOid}:{}), ...(row===4||row===5?{baseOid:task.previous}:{}),
      ...(row===7?{evidenceId:task.proof}:{}), ...(row===8||row===9?{acceptedOid}:{}),
      ...(row===6&&{candidateOid,resolutionOid:acceptedOid})})
  }
  timeline.push({...identity,id:task.id+'-end',stage:'accepted',action:'仓库已接收',at:clock(end),acceptedOid})
}
const lineage={repoId:'pararepo',observedAt:clock(50),trustedHead:batches.at(-1).head,batches,timeline,active:[],nextBefore:null}
const server = await preview({configFile:false,root:fileURLToPath(new URL('..',import.meta.url)),
  preview:{host:'127.0.0.1',port:0},logLevel:'error'})
let browser
try {
  browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'})
  const page=await browser.newPage({locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce',deviceScaleFactor:2})
  await page.route('**/api/overview',r=>r.fulfill({json:overview}))
  await page.route('**/api/local/catalog',r=>r.fulfill({json:{projects:[{id:'pelican',name:'Pelican',repoIds:[]}],csrfToken:'fixture'}}))
  await page.route('**/api/repositories/pararepo/lineage*',r=>r.fulfill({json:lineage}))
  const errors=[]
  page.on('pageerror',e=>errors.push(String(e)))
  for(const [width,height] of [[1512,982],[1710,1073]]){
    await page.setViewportSize({width,height});await page.goto(server.resolvedUrls.local[0])
    await page.getByRole('treeitem').filter({hasText:/^pararepo$/}).click()
    await page.getByRole('tab',{name:'流转图'}).click()
    const chart=page.getByRole('region',{name:'仓库工程流转图',exact:true})
    await chart.waitFor();await page.evaluate(()=>document.fonts.ready)
    const connectorColors = () => chart.locator('[data-et-connector]').evaluateAll(paths =>
      paths.map(path => [path.dataset.taskKey, getComputedStyle(path).stroke]))
    const band=chart.locator('.et-band[data-node-key="details-6"]')
    await band.waitFor()
    assert.deepEqual([...new Set((await connectorColors()).map(([,color]) => color))], [paperEdge])
    await page.keyboard.press('Tab')
    await band.focus()
    await band.locator('.et-focus-outline').waitFor({timeout:2500})
    assert.deepEqual(await band.locator('.et-focus-outline').evaluate(node => {
      const style = getComputedStyle(node)
      return [style.visibility, style.stroke]
    }), ['visible', sage])
    await band.click()
    const detail=chart.getByRole('region',{name:'选中节点详情'})
    await detail.getByText(tasks[0].title,{exact:true}).waitFor()
    await page.mouse.move(0,0)
    assert.equal(await chart.locator('.et-band').count(),36)
    assert.equal(await chart.locator('.et-point').count(),4)
    const chips=chart.getByRole('group',{name:'按任务定位'}).getByRole('button')
    assert.equal(await chips.count(),4)
    for(const [i,task] of tasks.entries()){
      const chip=chips.filter({hasText:task.name})
      await chip.waitFor()
      assert.equal(await chip.evaluate(async node => {
        await Promise.all(node.getAnimations().map(animation => animation.finished))
        return getComputedStyle(node).backgroundColor
      }),i===0?paperSoft:paper,task.name)
    }
    const focusedPathKeys = colors => [...new Set(colors.filter(([,color]) => color === sage).map(([key]) => key))]
    const originalPathKeys = focusedPathKeys(await connectorColors())
    assert.equal(originalPathKeys.length, 1)
    assert.deepEqual([...new Set(await chart.locator('.et-band > path:first-of-type').evaluateAll(paths =>
      paths.map(path => getComputedStyle(path).fill)))], [paperSoft])
    await chips.filter({hasText:tasks[1].name}).click()
    await chart.locator('.et-chip[aria-pressed="true"]').filter({hasText:tasks[1].name}).waitFor()
    const nextKey = JSON.stringify([tasks[1].id, tasks[1].revision])
    await page.waitForFunction(({nextKey, sage}) => {
      const paths = [...document.querySelectorAll('.et-drawing [data-et-connector]')]
      const traced = paths.filter(path => getComputedStyle(path).stroke === sage)
      return traced.length > 0 && traced.every(path => path.dataset.taskKey === nextKey)
    }, {nextKey, sage}, {timeout:3000})
    const switched = await connectorColors()
    assert.equal(focusedPathKeys(switched).length, 1, JSON.stringify(switched))
    assert.deepEqual(focusedPathKeys(switched), [nextKey])
    assert.ok(switched.filter(([key]) => originalPathKeys.includes(key)).every(([,color]) => color === paperEdge))
    await band.click()
    await detail.getByText(tasks[0].title,{exact:true}).waitFor()
    const result=await chart.evaluate(root=>{
      const box=e=>{const b=e.getBoundingClientRect();return {x:b.left,y:b.top,w:b.width,h:b.height}}
      const clipped=[],boundaries=[]
      for(const band of root.querySelectorAll('.et-band')){
        const shape=band.querySelector('path')
        const b=shape.getBBox();boundaries.push({id:band.dataset.nodeKey,left:b.x,right:b.x+b.width})
        for(const text of band.querySelectorAll('text')){
          const b=text.getBBox()
          if ([[.1,.18],[.9,.18],[.1,.82],[.9,.82]].some(([u,v])=>
            !shape.isPointInFill(new DOMPoint(b.x+b.width*u,b.y+b.height*v)))) clipped.push(text.textContent)
        }
      }
      return {chart:box(root),toolbar:box(root.querySelector('.et-toolbar')),axis:box(root.querySelector('.et-top')),
        rowHeights:[...root.querySelectorAll('.et-stages > div')].map(e=>box(e).h),
        detail:box(root.querySelector('.et-detail')),bands:root.querySelectorAll('.et-band').length,
        names:root.querySelectorAll('.et-band-name').length,drawingWidth:root.querySelector('.et-drawing').viewBox.baseVal.width,boundaries,clipped,overflow:document.documentElement.scrollWidth>innerWidth}
    })
    if(process.env.LINEAGE_LAYOUT_QA_DIR){
      const path=process.env.LINEAGE_LAYOUT_QA_DIR+'/fixture-'+width+'x'+height+'.png'
      await page.screenshot({path,animations:'disabled'});const {boundaries,...summary}=result;console.log(JSON.stringify({viewport:[width,height],...summary,path}))
    }
    // All bars use one ordered projection, even across different stages.
    const endpoints=new Map(result.boundaries.map(mark=>[mark.id,mark]))
    const pixelsByTime=new Map()
    function recordEdge(at, x) {
      assert(Number.isFinite(x))
      if(pixelsByTime.has(at))assert(Math.abs(pixelsByTime.get(at)-x)<1, 'same timestamp must align across stages')
      pixelsByTime.set(at,x)
    }
    for(const task of tasks)for(const [row,start,end] of task.spans){
      const mark=endpoints.get(task.id+'-'+row)
      recordEdge(start,mark.left)
      recordEdge(end,mark.right)
    }
    const ordered=[...pixelsByTime].sort(([a],[b])=>a-b).map(([,x])=>x)
    assert(ordered.every((x,i)=>!i||x>ordered[i-1]), 'event order survives projection')
    assert.equal(result.rowHeights.length,9,'nine common phases keep a single consistent rail')
    assert(Math.max(...result.rowHeights)-Math.min(...result.rowHeights)<1,'every row, including the receipt endpoint, uses the same height')
    assert(result.detail.w<=270 && result.detail.h<=150,'initial detail card must leave adjacent paths visible')
    assert.equal(result.overflow,false);assert.deepEqual(result.clipped,[])
    assert.equal(result.names,36,'all approved bands must carry an in-band name')
    assert(result.chart.y>=167&&result.chart.y<=193,'repository shell and plot top should align with the approved screen')
    assert(result.toolbar.h>=35&&result.toolbar.h<=50,'desktop task tools should occupy one line')
    assert(result.axis.h>=37&&result.axis.h<=52,'axis and toolbar should leave the chart its main area')
    // These tasks enter different stages at 09:32. Selection keeps the same projection.
    async function checkCoincidence() {
      assert(await chart.getByRole('region',{name:'工程节点时间轴'}).isVisible())
      const bounds=async key=>chart.locator('.et-band[data-node-key="'+key+'"] path').first().evaluate(path=>{
        const box=path.getBoundingClientRect()
        return {left:box.left,width:box.width}
      })
      const card=await bounds('details-6'), history=await bounds('history-2')
      const axisRight=await chart.locator('.et-corner').evaluate(e=>e.getBoundingClientRect().right)
      const viewRight=await chart.locator('.et-viewport').evaluate(e=>e.getBoundingClientRect().right)
      assert(card.left>=axisRight && card.left<viewRight,'simultaneous arrivals should be visible')
      assert(Math.abs(card.left-history.left)<2,'simultaneous events across tasks must align')
      assert(Math.abs(card.width-(endpoints.get('details-6').right-endpoints.get('details-6').left))<2,
        'selection must preserve the shared coordinate system')
    }
    await chips.filter({hasText:'历史需求分页'}).click()
    await detail.getByText(tasks[3].title,{exact:true}).waitFor()
    await checkCoincidence()
    await chart.getByRole('button',{name:'搜索任务或模块'}).click()
    await chart.getByRole('searchbox').fill('详情卡片')
    await chart.getByRole('list',{name:'匹配任务'}).getByRole('button').click()
    await detail.getByText(tasks[0].title,{exact:true}).waitFor()
    await checkCoincidence()
  }
  // On a phone the native scroll area is wider than the visible time axis.
  // In a multi-day history the newest episode may have a long empty middle.
  const recent = {
    ...lineage,
    batches: [
      {...batches[0],at:clock(38)},
      {...batches[1],at:clock(29)},
      {seq:1,at:clock(-3*24*60),kind:'initial',head:'a'.repeat(40),previous:null,members:[]},
    ],
    timeline:[
      {...timeline.find(n=>n.matrixId==='details'),id:'last-details',stage:'queue',at:clock(37),until:clock(38)},
      {...timeline.find(n=>n.matrixId==='design'),id:'last-design',stage:'queue',at:clock(27),until:clock(29)},
    ],
  }
  await page.route('**/api/repositories/pararepo/lineage*',r=>r.fulfill({json:recent}))
  await page.setViewportSize({width:390,height:650});await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('treeitem').filter({hasText:/^pararepo$/}).click()
  await page.getByRole('tab',{name:'流转图'}).click()
  const region=page.getByRole('region',{name:'仓库工程流转图',exact:true})
  await region.getByRole('group',{name:'按任务定位'}).getByRole('button').first().waitFor({timeout:5000})
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  await region.getByRole('group',{name:'按任务定位'}).getByRole('button').first().click()
  await region.getByRole('region',{name:'选中节点详情',exact:true}).waitFor()
  assert(await region.evaluate(g=>{
    const box=g.getBoundingClientRect(),viewport=g.querySelector('.et-viewport').getBoundingClientRect()
    return viewport.left>=box.left && viewport.right<=box.right+1
  }),'the time plot fits the narrow panel after locating a task')
  // A many-minute gap and parallel second-scale phases through the same entry point.
  const episodeStart = Date.parse(clock(0))
  const at = offset => new Date(episodeStart + offset).toISOString()
  const epoch = 587771
  const denseMembers = batches.slice(0,2).map(({members:[member]})=>({...member,
    acceptedOid:tasks[0].received, integrationEvidenceId:'shared-proof'}))
  const denseBatch = {...batches[0],at:at(epoch),members:denseMembers}
  const phaseSpans=[
    [['origin',0,0],['verification',510719,535076],['queue',535166,549314],['integration',550465,587189],['accepted',epoch,epoch]],
    [['origin',1201,1201],['verification',535468,536979],['queue',537066,549314],['integration',550465,587189],['accepted',epoch,epoch]],
  ]
  const denseTimeline=denseMembers.flatMap((member,index)=>phaseSpans[index].map(([stage,begin,end])=>({
    ...member,id:'dense-'+index+'-'+stage,stage,action:stage,at:at(begin),...(end!==begin&&{until:at(end)}),
  })))
  const dense={...lineage,batches:[denseBatch],timeline:denseTimeline,observedAt:at(epoch),trustedHead:denseBatch.head}
  await page.route('**/api/repositories/pararepo/lineage*',r=>r.fulfill({json:dense}))
  for(const width of [320,390,1280]){
    await page.setViewportSize({width,height:800})
    await page.goto(server.resolvedUrls.local[0])
    await page.getByRole('treeitem').filter({hasText:/^pararepo$/}).click()
    await page.getByRole('tab',{name:'流转图'}).click()
    const flow=page.getByRole('region',{name:'仓库工程流转图'})
    const axis=flow.locator('.et-axis')
    await flow.getByRole('button',{name:/2 项同批接收/}).waitFor()
    const ticks=await axis.locator('[data-at]').evaluateAll(groups=>groups.map(g=>{
      const label=g.querySelector('text'), tick=g.querySelector('line'), box=label.getBBox()
      return {at:Number(g.dataset.at),y:label.getAttribute('y'),left:box.x,right:box.x+box.width,x:Number(tick.getAttribute('x1'))}
    }))
    assert(ticks.length>=2, JSON.stringify({width,ticks,drawing:await axis.getAttribute('width')}))
    assert.equal(new Set(ticks.map(tick=>tick.y)).size,1)
    assert(ticks.every((tick,index)=>!index||tick.left>=ticks[index-1].right))
    assert(ticks.every(tick=>denseTimeline.some(node=>Date.parse(node.at)===tick.at||Date.parse(node.until)===tick.at)))
    const trail=await flow.locator('.et-band[data-node-key^="dense-"]').evaluateAll(bands=>Object.fromEntries(
      bands.map(b=>{const {x,width}=b.querySelector('path').getBBox();return [b.dataset.nodeKey,{x,width}]})))
    const first=trail['dense-0-queue'], second=trail['dense-1-queue'], validation=trail['dense-0-verification']
    assert(first.x<second.x&&Math.abs(first.x+first.width-second.x-second.width)<1)
    assert(validation.width>7)
    const quiet=validation.x-ticks[0].x
    assert(quiet/validation.width<4,'a quiet eight-minute span leaves room for seconds-long work')
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
    if(process.env.LINEAGE_LAYOUT_QA_DIR){
      await flow.screenshot({path:process.env.LINEAGE_LAYOUT_QA_DIR+'/event-axis-'+width+'.png',animations:'disabled'})
    }
  }
  assert.deepEqual(errors,[])
} finally {await browser?.close(); server.httpServer.close()}
