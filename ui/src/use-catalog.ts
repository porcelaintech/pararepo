import { useEffect, useState } from 'react'
import { isLoopbackHostname } from './agent-connections'

interface Group {id:string;name:string;repoIds:string[]}

export function useCatalog() {
  const [access,setAccess]=useState<{projects:Group[];csrfToken:string}|null>(null)
  async function reload(){
    const response=await fetch('/api/local/catalog',{credentials:'same-origin',mode:'same-origin',cache:'no-store'})
    if(!response.ok)throw Error('无法读取本机项目。')
    const value=await response.json()
    if(!Array.isArray(value.projects)||typeof value.csrfToken!=='string')throw Error('本机分组状态待核实。')
    setAccess(value)
  }
  useEffect(()=>{if(isLoopbackHostname(location.hostname))void reload().catch(()=>{})},[])
  async function post<T>(action:string,args:unknown):Promise<T>{
    if (!access) throw Error('无法读取本机仓库。')
    const r=await fetch('/api/local/catalog/'+action,{method:'POST',credentials:'same-origin',mode:'same-origin',cache:'no-store',
      headers:{'Content-Type':'application/json','X-Pararepo-CSRF':access.csrfToken},body:JSON.stringify(args)})
    const v=await r.json()
    if(!r.ok)throw Error(v.error?.message||'操作未完成。')
    return v.result
  }
  return {access, reload, post}
}
