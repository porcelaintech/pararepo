// Run against the built UI, optionally supplying the installed dashboard's loopback URL.
// Catalog responses are local fixtures so the check never opens a system picker or writes user data.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const supplied = process.argv[2]
if (supplied && !['localhost','127.0.0.1','[::1]'].includes(new URL(supplied).hostname)) {
  throw new Error('Use the local dashboard URL.')
}
const projects = [{id:'tools', name:'开发工具', repoIds:['docs']}]
const repos = [{id:'app', name:'Pararepo'}, {id:'docs', name:'文档站'}]
const overview = {projects, repos, matrices:[], queue:[], artifacts:[]}
const folder = {name:'演示仓库', token:'fixture', folder:'/示例/演示仓库', kind:'files', files:[]}
const server = supplied ? null : await preview({
  configFile:false, root:fileURLToPath(new URL('..',import.meta.url)),
  preview:{host:'127.0.0.1',port:0}, logLevel:'error',
})
let browser
try {
  browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'})
  const page = await browser.newPage({viewport:{width:1440,height:1060}})
  let selectedFolder = folder
  await page.route('**/api/**', async route => {
    const responses = {
      '/api/overview':overview,
      '/api/local/catalog':{projects,csrfToken:'fixture'},
      '/api/local/catalog/choose-folder':{result:selectedFolder},
      '/api/local/catalog/choose-files':{result:{...folder,files:[{path:'README.md',size:12}]}},
    }
    const response = responses[new URL(route.request().url()).pathname]
    if (response) await route.fulfill({json:response})
    else await route.fulfill({status:404,body:'Unsupported test operation'})
  })
  await page.goto(supplied || server.resolvedUrls.local[0])
  await page.getByRole('button',{name:'管理 Project 和 Repo'}).click()
  const dialog = page.getByRole('dialog',{name:'组织仓库'})
  const operation = dialog.getByRole('combobox',{name:/操作/})
  const confirm = dialog.getByRole('button',{name:'确认',exact:true})

  async function frame(mode, height, footerTop) {
    assert.equal(await dialog.getAttribute('data-mode'),mode)
    const actual = await dialog.evaluate(el => {
      const panel = el.getBoundingClientRect()
      const relative = node => {
        const r = node.getBoundingClientRect()
        return [r.x-panel.x,r.y-panel.y,r.width,r.height].map(Math.round)
      }
      const title = el.querySelector('[data-slot=card-title]')
      const field = el.querySelector('.catalog-field')
      const select = field.querySelector('[role=combobox]')
      return {
        size:[Math.round(panel.width),Math.round(panel.height)],
        title:relative(title).slice(0,2), titleFont:[getComputedStyle(title).fontSize,getComputedStyle(title).fontWeight],
        label:relative(field).slice(0,2), labelFont:[getComputedStyle(field).fontSize,getComputedStyle(field).fontWeight],
        select:relative(select), border:getComputedStyle(select).borderTopWidth,
        footer:[...el.querySelectorAll('[data-slot=card-footer] button')].map(relative),
      }
    })
    assert.deepEqual(actual,{
      size:[320,height],title:[16,16],titleFont:['18px','600'],
      label:[16,75],labelFont:['12px','500'],select:[16,93,288,37],border:'0px',
      footer:[[16,footerTop,140,32],[164,footerTop,140,32]],
    },mode+' ReUI card geometry')
    return {mode,...actual}
  }
  const frames = [await frame('create',404,356)]
  assert.equal(await dialog.locator('[data-slot="card"]').evaluate(el => getComputedStyle(el).backgroundColor),'rgb(243, 241, 236)')
  assert.equal(await page.locator('.app-header').evaluate(el => getComputedStyle(el).backgroundColor),'rgb(217, 215, 210)')
  assert.equal(await confirm.isDisabled(),true)
  await dialog.getByRole('textbox',{name:'Project 名称'}).fill('示例项目')
  assert.equal(await confirm.isEnabled(),true)

  await operation.click()
  const menu = dialog.getByRole('listbox')
  await menu.getByRole('option').last().waitFor()
  assert.deepEqual(await menu.getByRole('option').allTextContents(),['新建 Project','将 Repo 加入 Project','新建或接入 Repo'])
  const menuBox = await menu.boundingBox(), dialogBox = await dialog.boundingBox()
  assert.deepEqual([menuBox.x-dialogBox.x,menuBox.y-dialogBox.y,menuBox.width,menuBox.height].map(Math.round),[16,142,288,104])
  await menu.getByRole('option',{name:'将 Repo 加入 Project'}).click()
  frames.push(await frame('add',398,350))
  await dialog.getByRole('combobox',{name:/归入 Project/}).click()
  await menu.getByRole('option',{name:'开发工具'}).click()
  assert.equal(await dialog.getByRole('checkbox',{name:'文档站'}).isDisabled(),true)
  await dialog.getByRole('checkbox',{name:'Pararepo'}).check()
  assert.equal(await confirm.isEnabled(),true)

  await operation.focus()
  await operation.press('ArrowDown')
  await menu.waitFor()
  await page.waitForFunction(()=>document.activeElement?.getAttribute('role')==='option')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await menu.waitFor({state:'hidden'})
  await dialog.locator('[role=combobox]').first().getByText('新建或接入 Repo',{exact:true}).waitFor()
  frames.push(await frame('repo',346,298))
  assert.equal(await confirm.isDisabled(),true)
  await dialog.getByRole('button',{name:'选择目录'}).click()
  await dialog.getByRole('button',{name:'选择首版文件'}).click()
  const file = dialog.getByRole('checkbox',{name:'README.md'})
  await file.waitFor()
  assert.equal(await file.isChecked(),true)
  assert.equal(await confirm.isEnabled(),true)
  await file.uncheck()
  assert.equal(await confirm.isDisabled(),true)

  selectedFolder = {...folder,kind:'existing',choices:[
    {targetRef:'main',product:'生产',lastChange:'基线一'},{targetRef:'next',product:'开发',lastChange:'基线二'},
  ]}
  await dialog.getByRole('button',{name:'更换目录'}).click()
  await dialog.getByRole('combobox',{name:/产品基线/}).click()
  await menu.getByRole('option',{name:/生产.*main/}).click()
  assert.equal(await confirm.isEnabled(),true)

  await page.setViewportSize({width:350,height:640})
  await operation.click()
  await menu.waitFor()
  assert.equal(await dialog.evaluate(el=>el.scrollWidth <= el.clientWidth),true)
  await page.keyboard.press('Escape')
  await menu.waitFor({state:'hidden'})
  assert.equal(await dialog.isVisible(),true)
  await dialog.getByRole('button',{name:'取消'}).click()
  assert.equal(await dialog.isVisible(),false)
  console.log(JSON.stringify({registryExample:'@reui/c-card-4',frames},null,2))
} finally {
  await browser?.close()
  await server?.close()
}
