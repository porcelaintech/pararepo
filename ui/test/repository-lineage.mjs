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
const overview = {repos:[repo('Web'),repo('API')],matrices:[],queue:[],artifacts:[]}
const server = await preview({configFile:false,root:fileURLToPath(new URL('..',import.meta.url)),
  preview:{host:'127.0.0.1',port:0},logLevel:'error'})
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'})
  const page = await browser.newPage({viewport:{width:390,height:844}})
  await page.route('**/api/overview', route => route.fulfill({json:overview}))
  await page.route('**/api/repositories/**', route => {
    const url = new URL(route.request().url())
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
} finally {
  await browser?.close()
  server.httpServer.close()
}
