import { useRef, useState } from 'react'
import { Select } from '@base-ui/react/select'
import { ChevronDown } from 'lucide-react'
import { Button } from './components/ui/button'
import { Card, CardHeader, CardTitle, CardContent, CardFooter } from './components/ui/card'
import type { Repository } from './overview'
import type { useCatalog } from './use-catalog'
import './project-actions.css'

interface Folder {token:string;folder:string;name:string;kind:'existing'|'empty'|'files';files:{path:string;size:number}[];choices?:{targetRef:string;product:string;lastChange:string}[]}
type Mode='create'|'add'|'repo'

const operations = [
  { value:'create', label:'新建 Project' },
  { value:'add', label:'将 Repo 加入 Project' },
  { value:'repo', label:'新建或接入 Repo' },
] as const

function CatalogSelect<T extends string>({label, value, items, disabled, change}:{
  label:string; value:T; items:ReadonlyArray<{value:T;label:string}>; disabled:boolean; change:(value:T)=>void
}) {
  const [open,setOpen]=useState(false)
  return <div className="catalog-field">
    <Select.Root<T> items={items} value={value} disabled={disabled} modal={false}
      open={open} onOpenChange={setOpen} onValueChange={next=>{if(next!==null)change(next)}}>
      <Select.Label>{label}</Select.Label>
      <Select.Trigger className="catalog-select" title={items.find(item=>item.value===value)?.label}><Select.Value/><Select.Icon render={<ChevronDown size={16}/>} aria-hidden="true"/></Select.Trigger>
      {open&&<Select.Positioner alignItemWithTrigger={false} style={{position:'static',transform:'none'}}>
        <Select.Popup className="catalog-menu">
          {items.map(item=><Select.Item key={item.value} value={item.value} className="catalog-menu-option" title={item.label}>
            <Select.ItemText>{item.label}</Select.ItemText>
          </Select.Item>)}
        </Select.Popup>
      </Select.Positioner>}
    </Select.Root>
  </div>
}

export function ProjectActions({repos,refresh,select,catalog}:{catalog:ReturnType<typeof useCatalog>;repos:Repository[];refresh:()=>void;select:(id:string)=>void}){
  const {access,reload,post}=catalog
  const [mode,setMode]=useState<Mode>('create'),[name,setName]=useState(''),[destination,setDestination]=useState('')
  const [selected,setSelected]=useState<string[]>([]),[paths,setPaths]=useState<string[]>([])
  const [draft,setDraft]=useState<Folder|null>(null),[ref,setRef]=useState('')
  const [error,setError]=useState(''),[busy,setBusy]=useState(false)
  const dialog=useRef<HTMLDialogElement>(null), id=useRef(''),writing=useRef(false)
  async function perform(fn:()=>Promise<void>){
    if(writing.current)return
    writing.current=true;setBusy(true);setError('')
    try{await fn()}catch(e){setError(e instanceof Error?e.message:'操作未完成。')}finally{writing.current=false;setBusy(false)}
  }
  function start(next:Mode){setMode(next);id.current=crypto.randomUUID();setName('');setSelected([]);setPaths([]);setDraft(null);setDestination('');setRef('');setError('')}
  function open(){start('create');dialog.current?.showModal();void reload().catch(()=>setError('无法刷新项目列表。'))}
  async function folder(){const value=await post<Folder&{cancelled?:boolean}>('choose-folder',{});if(!value.cancelled){setDraft(value);setPaths([]);setRef('')}}
  async function files(){if(!draft)return;const value=await post<Folder&{cancelled?:boolean}>('choose-files',{token:draft.token});if(!value.cancelled){setDraft(value);setPaths(value.files.map(f=>f.path))}}
  async function save(){
    if(mode==='create')await post('create',{id:id.current,name,repoIds:selected})
    else if(mode==='add')await post('add',{projectId:destination,repoIds:selected})
    else {
      if(!draft)return
      const result=await post<{repoId:string}>('confirm-repo',{token:draft.token,paths,...destination&&{projectId:destination},...ref&&{targetRef:ref}})
      select(result.repoId)
    }
    refresh();await reload();dialog.current?.close()
  }
  const blocked=busy||(mode==='create'?!name.trim():mode==='add'?(!destination||!selected.length):(!draft||(draft.kind==='files'&&!paths.length)))
  const members=access?.projects.find(p=>p.id===destination)?.repoIds??[]
  if(!access)return null
  return <div className="catalog-actions">
    <button className="catalog-trigger" aria-label="管理 Project 和 Repo" onClick={open}>＋</button>
    <dialog data-mode={mode} ref={dialog} aria-labelledby="organize-project" onCancel={e=>{if(busy)e.preventDefault()}}>
      <Card className="w-full max-w-xs">
        <CardHeader className="border-b">
          <CardTitle id="organize-project" role="heading" aria-level={2}>组织仓库</CardTitle>
        </CardHeader>
        <CardContent>
          <CatalogSelect label="操作" value={mode} items={operations} disabled={busy} change={start}/>
          {mode==='create'?<label className="catalog-field">Project 名称<input value={name} maxLength={100} onChange={e=>setName(e.target.value)} disabled={busy}/></label>:
            <CatalogSelect label="归入 Project" value={destination} disabled={busy}
              items={[{value:'',label:mode==='repo'?'暂不分组':'选择 Project'},...access.projects.map(p=>({value:p.id,label:p.name}))]}
              change={value=>{setDestination(value);setSelected([])}}/>}
          {mode==='repo'?<>
            <button disabled={busy} onClick={()=>void perform(folder)}>{draft?'更换目录':'选择目录'}</button>
            {draft&&<p className="catalog-path">{draft.folder}</p>}
            {draft?.kind==='empty'&&<p>将在这个空目录建立 Git 仓库。</p>}
            {draft?.kind==='existing'&&draft.choices&&draft.choices.length>1&&
              <CatalogSelect label="产品基线" value={ref} disabled={busy} change={setRef}
                items={[{value:'',label:'使用已确认的基线'},...draft.choices.map(c=>({value:c.targetRef,label:c.product+' · '+c.lastChange+' · '+c.targetRef}))]}/>}
            {draft?.kind==='files'&&<>
              <button disabled={busy} onClick={()=>void perform(files)}>选择首版文件</button>
              {draft.files.length>0&&<fieldset><legend>本次提交范围</legend>{draft.files.map(f=><label key={f.path} className="catalog-option" title={f.path}>
                <input type="checkbox" checked={paths.includes(f.path)} onChange={e=>setPaths(e.target.checked?[...paths,f.path]:paths.filter(p=>p!==f.path))}/><span>{f.path}</span></label>)}</fieldset>}
            </>}
          </>:repos.length>0&&<fieldset><legend>选择 Repo</legend>{repos.map(r=><label key={r.id} className="catalog-option" title={r.name}>
            <input type="checkbox" disabled={busy||(mode==='add'&&members.includes(r.id))} checked={selected.includes(r.id)||(mode==='add'&&members.includes(r.id))}
              onChange={e=>setSelected(e.target.checked?[...selected,r.id]:selected.filter(i=>i!==r.id))}/><span>{r.name}</span></label>)}</fieldset>}
          {error&&<p role="alert">{error}</p>}
        </CardContent>
        <CardFooter className="border-t gap-2">
          <Button variant="outline" className="flex-1" disabled={busy} onClick={()=>dialog.current?.close()}>取消</Button>
          <Button className="flex-1" disabled={blocked} onClick={()=>void perform(save)}>{busy?'处理中…':'确认'}</Button>
        </CardFooter>
      </Card>
    </dialog>
  </div>
}
