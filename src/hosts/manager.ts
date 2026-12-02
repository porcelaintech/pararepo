import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { inspectHostHooks, installHostHooks, uninstallHostHooks } from './install.ts'
import { inspectHostMcp, installHostMcp, uninstallHostMcp } from './mcp-install.ts'
import { allowCodexPararepo } from './codex-approval.ts'
import { DeepSeekDesktopError, deepSeekDesktopMessages, inspectDeepSeekHost, installDeepSeekHost, uninstallDeepSeekHost } from './deepseek/install.ts'
import { RpcError } from '../transport.ts'
import { managedHosts as ids, type ManagedHost as HostName } from './identity.ts'

const names = { codex:'Codex', claude:'Claude Code', deepseek:'DeepSeek Harness' }
type Part = 'absent'|'partial'|'present'|'conflict'
export type ConnectionStatus = 'not_installed'|'available'|'partial'|'awaiting_host'|'connected'|'conflict'
export type HostInfo = {id:HostName;name:string;installed:boolean;configured:boolean;connected:boolean;status:ConnectionStatus;detail:string;lastSeenAt?:string}
export type HostManagerOptions = {home:string;stateRoot:string;cliPath:string;nodePath:string;hostPaths?:Partial<Record<HostName,string>>}
type Receipt = {recipe:string;lastSeenAt:string}
const descriptions:Record<ConnectionStatus,string> = {
  not_installed:'没有找到此 Agent 的本机可执行文件。',
  available:'可为这个 Agent 配置本机连接。',
  partial:'仅部分连接配置存在，可补全或移除 Pararepo 自己的配置。',
  awaiting_host:'配置已就绪。请在宿主完成其要求的信任步骤；下次原生会话调用工具时将验证连接。',
  connected:'已收到经过会话身份核对的 Pararepo 工具调用。',
  conflict:'存在不同的同名配置，或无法可靠读取现有设置；已保留原设置。',
}
const quote = (s:string) => "'" + s.replace(/'/gu, "'\\''") + "'"

function allowed(id:string):asserts id is HostName {
  if (!(ids as string[]).includes(id)) throw new Error('Unknown local Agent')
}
function executable(file:string) {
  try { return isAbsolute(file) && statSync(file).isFile() && (accessSync(file,constants.X_OK),true) }
  catch { return false }
}
function binary(id: HostName, o: HostManagerOptions): string|undefined {
  if (o.hostPaths && id in o.hostPaths) {
    const f=o.hostPaths[id]
    return f && executable(f) ? f : undefined
  }
  const bin=id==='deepseek'?'dsh':id
  const files:string[]=[]
  // Settings manages the reserved desktop profile. A standalone dsh cannot own it.
  if(id==='deepseek') for(const root of [join(o.home,'Applications'), '/Applications']){
    files.push(join(root,'DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'))
  }
  files.push(...['.local/bin','bin','.volta/bin'].map(p=>join(o.home,p,bin)))
  files.push(...['/opt/homebrew/bin','/usr/local/bin','/usr/bin'].map(p=>join(p,bin)))
  if (id==='codex') for(const root of ['/Applications', join(o.home,'Applications')]){
    files.push(join(root,'ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),join(root,'Codex.app/Contents/Resources/codex'))
  }
  return files.find(executable)
}
function pathSetting(o:HostManagerOptions,name:string,defaultRelative:string) {
  const fromHost=resolve(o.home)===resolve(homedir()) ? process.env[name] : undefined
  return fromHost && isAbsolute(fromHost) ? fromHost : join(o.home,defaultRelative)
}
function connectionReceipt(id:HostName,o:HostManagerOptions) {
  const recipe = createHash('sha256').update(JSON.stringify([id,o.nodePath,o.cliPath,o.stateRoot])).digest('hex')
  return {recipe,path:join(o.stateRoot,'agents',id+'.json')}
}

function definitions(id:HostName,o:HostManagerOptions,exe:string) {
  const {recipe}=connectionReceipt(id,o)
  const root=join(o.stateRoot,'agents')
  const dshHome=pathSetting(o,'DSH_HOME','.dsh')
  const ds={ directory:join(root,'deepseek-'+recipe.slice(0,12)),nodePath:o.nodePath,cliPath:o.cliPath,
    executable:exe, profile:'desktop', pararepoHome:o.stateRoot,dshHome,hostHome:o.home }
  const host:'claude'|'codex'=id==='claude'?'claude':'codex'
  const configDirectory=id==='claude'?pathSetting(o,'CLAUDE_CONFIG_DIR','.claude'):pathSetting(o,'CODEX_HOME','.codex')
  const command='env '+quote('PARAREPO_HOME='+o.stateRoot)+' '+quote(o.nodePath)+' '+quote(o.cliPath)+' hook '+id
  return {ds,hook:{host,configDirectory,command} as const,
    mcp:{host,configDirectory,executable:exe,argv:[o.nodePath,o.cliPath,'mcp'],homeDirectory:o.home,pararepoHome:o.stateRoot}}
}

function configuration(id:HostName,o:HostManagerOptions,exe:string): Part {
  const d=definitions(id,o,exe)
  if(id==='deepseek') return inspectDeepSeekHost(d.ds)
  const hooks=inspectHostHooks(d.hook), mcp=inspectHostMcp(d.mcp)
  if(hooks==='conflict'||mcp==='conflict') return 'conflict'
  if(hooks==='present' && mcp==='present') return 'present'
  return hooks==='absent' && mcp==='absent'?'absent':'partial'
}

function mutate(id:HostName,o:HostManagerOptions,install:boolean) {
  const exe=binary(id,o)
  if(!exe) throw new Error('Agent executable is unavailable')
  const d=definitions(id,o,exe)
  let before:Part
  try { before=configuration(id,o,exe) } catch { throw new Error(descriptions.conflict) }
  if(before==='conflict') throw new Error(descriptions.conflict)
  if((install && before==='present') || (!install && before==='absent')) return
  if(id==='deepseek') {
    if(install) installDeepSeekHost(d.ds)
    else uninstallDeepSeekHost(d.ds)
  } else if(install) {
    const mcp=installHostMcp(d.mcp)
    try { installHostHooks(d.hook) }
    catch(error) {
      if(mcp.changed) uninstallHostMcp(d.mcp)
      throw error
    }
  } else {
    const mcp=uninstallHostMcp(d.mcp)
    try { uninstallHostHooks(d.hook) }
    catch(error){
      if(mcp.changed) installHostMcp(d.mcp)
      throw error
    }
  }
  rmSync(connectionReceipt(id,o).path,{force:true})
}

function inspect(id:HostName, options:HostManagerOptions): HostInfo {
  const exe=binary(id,options)
  const initial={id,name:names[id],installed:Boolean(exe),configured:false,connected:false}
  if(!exe) return {...initial,status:'not_installed',detail:descriptions.not_installed}
  let stage:ConnectionStatus
  let attestation:Receipt|undefined
  try{
    const state=configuration(id,options,exe)
    stage=state==='present'?'awaiting_host':state==='absent'?'available':state
    const receipt=connectionReceipt(id,options)
    if(stage==='awaiting_host' && existsSync(receipt.path)) {
      const saved=JSON.parse(readFileSync(receipt.path,'utf8'))
      if(saved.recipe===receipt.recipe && typeof saved.lastSeenAt==='string' && Number.isFinite(Date.parse(saved.lastSeenAt))) {
        attestation=saved;stage='connected'
      }
    }
  }catch{stage='conflict'}
  return {...initial,configured:stage==='awaiting_host'||stage==='connected',connected:stage==='connected',status:stage,detail:descriptions[stage],...(attestation?{lastSeenAt:attestation.lastSeenAt}:{})}
}

type ConnectionAction = 'connect'|'disconnect'|'allow-always'
type WorkerJob = {action:'list'} | {action:ConnectionAction; id:HostName}
if(!isMainThread && workerData?.kind==='pararepo-host-configuration') {
  try {
    const {job,options}=workerData as {job:WorkerJob;options:HostManagerOptions}
    let value
    if(job.action==='list') value={hosts:ids.map(id=>inspect(id,options))}
    else if(job.action==='allow-always') {
      const exe=binary('codex',options)
      if(job.id!=='codex' || !exe || configuration('codex',options,exe)!=='present') {
        throw new Error('A configured local Pararepo connection in Codex is required.')
      }
      value=await allowCodexPararepo(definitions('codex',options,exe).mcp)
    } else {
      mutate(job.id,options,job.action==='connect')
      value=inspect(job.id,options)
    }
    parentPort?.postMessage({ok:true,value})
  } catch (error) {
    parentPort?.postMessage({
      error:error instanceof Error?error.message:'Could not read or change Agent settings',
      code:error instanceof DeepSeekDesktopError ? error.code : undefined,
    })
  }
}
function configureInWorker<T>(job:WorkerJob,options:HostManagerOptions):Promise<T> {
  return new Promise((ok,fail)=>{
    const worker=new Worker(new URL('./manager.ts',import.meta.url),{execArgv:[],workerData:{kind:'pararepo-host-configuration',job,options}})
    worker.once('message',result=>{
      if(result.ok) return ok(result.value)
      if(typeof result.code==='string' && Object.hasOwn(deepSeekDesktopMessages,result.code)){
        const code=result.code as keyof typeof deepSeekDesktopMessages
        return fail(new RpcError(code,deepSeekDesktopMessages[code],409))
      }
      fail(new Error(result.error))
    })
    worker.once('error',fail)
    worker.once('exit',()=>fail(new Error('Agent connection worker stopped before reporting its result')))
  })
}

export function createHostManager(options:HostManagerOptions) {
  for(const key of ['home','stateRoot','cliPath','nodePath'] as const) if(!isAbsolute(options[key])) throw new Error('Host manager requires absolute installation paths')
  // The host may launch Node through a symlink; its callback sees process.execPath resolved.
  options={...options,nodePath:realpathSync(options.nodePath),cliPath:realpathSync(options.cliPath)}
  const busy=new Set<HostName>()
  let listing:Promise<{hosts:HostInfo[]}>|undefined
  function list() {
    if(listing) return listing
    const pending=configureInWorker<{hosts:HostInfo[]}>({action:'list'},options).finally(()=>{
      if(listing===pending) listing=undefined
    })
    return listing=pending
  }
  async function change<T>(id:string,action:ConnectionAction) {
    allowed(id)
    if(busy.has(id)) throw new Error('A connection change is already in progress')
    busy.add(id)
    try {
      return await configureInWorker<T>({action,id},options)
    }finally{
      listing=undefined
      busy.delete(id)
    }
  }
  return {
    list,
    connect:(id:string)=>change<HostInfo>(id,'connect'),disconnect:(id:string)=>change<HostInfo>(id,'disconnect'),
    allowCodexAlways:()=>change<{changed:boolean}>('codex','allow-always'),
    /** Internal only: call after native session authentication AND a real MCP request. */
    observeHandshake(id:string) {
      allowed(id)
      // An authenticated request is the connection evidence. Configuration
      // inspection belongs to settings and can run an external host CLI.
      const receipt=connectionReceipt(id,options)
      try {
        const current=JSON.parse(readFileSync(receipt.path,'utf8')) as Receipt
        if(current.recipe===receipt.recipe && Date.now()-Date.parse(current.lastSeenAt)<30_000) return
      } catch { /* Record the first successful observation. */ }
      mkdirSync(dirname(receipt.path),{recursive:true,mode:0o700})
      const tmp=receipt.path+'.'+randomUUID()+'.tmp'
      try{writeFileSync(tmp,JSON.stringify({recipe:receipt.recipe,lastSeenAt:new Date().toISOString()}),{flag:'wx',mode:0o600});renameSync(tmp,receipt.path)}
      finally{rmSync(tmp,{force:true})}
    },
  }
}
