import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright-core'
import {preview} from 'vite'

const at = '2026-11-24T08:00:00Z'
const task = (matrixId, revision) => ({matrixId,revision,title:matrixId==='a' ? '修订核对' : '其他需求'})
const archive = (id,label,createdAt) => ({id,label,createdAt,repoId:'web',source:'source-'+id,inUse:false})
const receipt = (received,excluded=[]) => ({
  received,excluded,observedAt:at,evidenceId:'a'.repeat(64),dmgSha256:'b'.repeat(64),manifestSha256:'c'.repeat(64),
})
const prefix = '用于窄屏归档列表测试的长版本名称，尾部用来识别具体版本'
const snapshot = {
  repos:[{id:'web',name:'Web',trustedHead:'abc',observedHead:'abc',versionDiff:null}],queue:[],
  matrices:[{id:'a',title:'同名需求当前修订',goal:'同名需求当前修订',repoIds:['web'],revision:2,stage:'delivered',
    target:'repo_accepted',createdAt:at,updatedAt:at,dependencies:[],acceptedSources:{web:'abc'}}],
  artifacts:[
    {...archive('new',prefix+' · 当前版',at),inUse:true,installation:receipt([task('a',2),task('b',1)],[task('waiting',1)])},
    {...archive('old',prefix+' · 历史版','2026-11-23T08:00:00Z'),installation:receipt([task('a',1)])},
    archive('bare','仅归档','2026-11-22T08:00:00Z'),
  ],
}
const server = await preview({configFile:false,root:fileURLToPath(new URL('..',import.meta.url)),
  preview:{host:'127.0.0.1',port:0},logLevel:'error'})
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'})
  const page = await browser.newPage({viewport:{width:390,height:844}})
  await page.route('**/api/overview', route => route.fulfill({json:snapshot}))
  await page.goto(server.resolvedUrls.local[0])
  await page.getByRole('treeitem').filter({hasText:'Web'}).click()
  const releases = page.getByRole('region',{name:'发布和归档'})
  const version = releases.getByRole('button',{name:/当前版.*共收录 2 项.*未收录 1 项/})
  const versionLabel = version.locator('.board-version-label')
  assert.equal(await versionLabel.textContent(),prefix+' · 当前版')
  assert.equal(await version.locator('.board-version-summary').evaluate(summary => {
    const style = getComputedStyle(summary)
    return style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis' && summary.scrollWidth > summary.clientWidth
  }), true)
  assert.ok((await version.getAttribute('title')).includes(prefix + ' · 当前版'))
  assert.equal((await version.boundingBox()).height, 30)
  await version.click()
  const dialog = page.getByRole('dialog')
  const search = dialog.getByRole('textbox',{name:'查找需求'})
  await search.waitFor()
  assert.equal(await search.locator('xpath=ancestor::*[contains(@class,"ui-tfc")]').count() > 0,true)
  assert.equal(await dialog.getByRole('combobox',{name:'对照版本'}).getAttribute('data-slot'),'native-select')
  assert.equal(await dialog.getByText('当前在用',{exact:true}).isVisible(),false)
  await search.fill('waiting')
  await dialog.getByText('waiting',{exact:true}).waitFor()
  await dialog.getByText('锁定时未收录',{exact:true}).waitFor()
  await search.fill('later')
  await dialog.getByText('该回执未记录匹配的需求').waitFor()
  await dialog.getByRole('combobox',{name:'对照版本'}).selectOption('old')
  await dialog.getByText('两份回执均未记录匹配的需求').waitFor()
  await search.fill('修订核对')
  await dialog.getByText('已收录 · 修订 1',{exact:true}).waitFor()
  assert.equal(await dialog.getByText('其他需求',{exact:true}).count(),0)
  await dialog.getByText('版本来源与安装回执',{exact:true}).click()
  await dialog.getByText('当前在用',{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await releases.getByRole('button',{name:/历史版/}).click()
  await dialog.getByRole('button',{name:'查看当前修订 2'}).waitFor()
  await dialog.getByRole('combobox',{name:'对照版本'}).selectOption('new')
  await dialog.getByText(/修订 2 → 1/).waitFor()
  await page.keyboard.press('Escape')
  await releases.getByRole('button',{name:'查看归档 仅归档'}).click()
  await dialog.getByText('暂无可核验的本机清单').waitFor()
  assert.equal(await dialog.getByRole('textbox').count(),0)
} finally {
  await browser?.close()
  server.httpServer.close()
}
