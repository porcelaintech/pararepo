// Exercise a built dashboard against its own disposable local catalog.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { LocalRuntime } from '../../src/local.ts'

const home = await mkdtemp(join(tmpdir(),'pararepo-rename-'))
const root = fileURLToPath(new URL('../../',import.meta.url))
let browser, server
try {
  const rt = new LocalRuntime(home)
  try {
    for (const id of ['root-repo','nested-repo']) rt.store.registerRepo({id,authority:id,name:id})
    for (const name of ['分组一','分组二']) rt.catalog.create(name,['nested-repo'],new Set(['nested-repo']))
  } finally { rt.close() }

  server = spawn(process.execPath,['src/cli.ts','serve'],{
    cwd:root, env:{...process.env,PARAREPO_HOME:home}, stdio:['ignore','pipe','inherit'],
  })
  const lines = createInterface({input:server.stdout})
  const [ready] = await once(lines,'line',{signal:AbortSignal.timeout(15000)})
  const url = JSON.parse(ready).url
  browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'})
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.goto(url)
  await page.getByRole('button',{name:'管理 Project 和 Repo'}).waitFor()
  const row = name => page.getByRole('treeitem',{name,exact:true})
  const title = name => page.getByRole('heading',{name,level:1,exact:true})
  const menu = page.getByRole('menuitem',{name:'重命名'})
  const dialog = page.getByRole('dialog',{name:'重命名仓库'})
  const field = dialog.getByRole('textbox',{name:'显示名称'})
  async function edit(target) {
    await target.getByText(await target.getAttribute('aria-label'),{exact:true}).click({button:'right'})
    await menu.click()
    await field.waitFor()
  }
  await row('root-repo').click()
  await title('root-repo').waitFor()
  await row('root-repo').dblclick()
  assert.equal(await dialog.count(),0)
  await edit(row('nested-repo').last())
  assert.equal(await field.inputValue(),'nested-repo')
  await field.fill('   ')
  assert.equal(await dialog.getByRole('button',{name:'保存'}).isDisabled(),true)
  await field.fill('临时编辑')
  await field.press('Escape')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await row('nested-repo').count(),2)
  await title('root-repo').waitFor()

  await edit(row('nested-repo').first())
  await field.fill('  新仓库名称  ')
  await field.press('Enter')
  await row('新仓库名称').nth(1).waitFor()
  await title('root-repo').waitFor()
  await row('新仓库名称').last().click()
  await title('新仓库名称').waitFor()

  await edit(row('root-repo'))
  await field.fill('顶层新名称')
  await dialog.getByRole('button',{name:'保存'}).click()
  await row('顶层新名称').waitFor()
  await page.reload()
  await row('新仓库名称').nth(1).waitFor()
  await row('顶层新名称').click()
  await title('顶层新名称').waitFor()
  console.log('Right click, cancellation, both placements, repeated appearances, selection and reload passed.')
} finally {
  await browser?.close()
  if (server && server.exitCode === null && !server.signalCode) {
    const exited = once(server,'exit')
    server.kill('SIGTERM')
    await exited
  }
  await rm(home,{recursive:true,force:true})
}
