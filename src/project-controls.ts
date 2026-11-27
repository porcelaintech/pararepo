import type { LocalRuntime } from './local.ts';
import { CatalogInputError } from './project-catalog.ts';
import { GovernanceError } from './git.ts';
import { initializeSelected, inspectRepoFolder, pickRepoFolder, pickRepoFiles, selectRepoFiles, type RepoDraft } from './repo-creation.ts';
import { RpcError } from './transport.ts';

export type CatalogOperation = 'list'|'create'|'add'|'rename-repo'|'choose-folder'|'choose-files'|'confirm-repo';
const invalid=(message:string):never=>{throw new RpcError('invalid_catalog_request',message,400)};
function string(v:unknown):string {
  if(typeof v!=='string'||!v.trim()||v.length>500) return invalid('无效的名称或标识。');
  return v;
}
function strings(v:unknown):string[] {
  if(!Array.isArray(v)||v.length>2000) return invalid('请选择有效条目。');
  return v.map(string);
}
export function localProjectControls(rt:LocalRuntime,available:()=>Promise<ReadonlySet<string>>,picker={folder:pickRepoFolder,files:pickRepoFiles}) {
  const drafts=new Map<string,{draft:RepoDraft;time:number;initialized:boolean;busy:boolean;result?:unknown}>();
  return async (op:CatalogOperation,args:Record<string,unknown>)=>{
    const now=Date.now();
    for(const [id,state] of drafts)if(!state.busy&&now-state.time>30*60_000)drafts.delete(id);
    try{
      if(op==='list')return rt.catalog.list();
      if(op==='create')return rt.catalog.create(string(args.name),strings(args.repoIds),await available(),string(args.id));
      if(op==='add')return rt.catalog.add(string(args.projectId),strings(args.repoIds),await available());
      if(op==='rename-repo')return rt.catalog.renameRepo(string(args.repoId),string(args.name),await available());
      if(op==='choose-folder'){
        const folder=await picker.folder();
        if(!folder)return {cancelled:true};
        const draft=inspectRepoFolder(folder);
        const choices=draft.kind==='existing'?rt.baselineChoices(draft.folder):[];
        drafts.set(draft.token,{draft,time:now,initialized:false,busy:false});
        return {...draft,choices};
      }
      const entry=drafts.get(string(args.token));if(!entry)return invalid('选择已过期，请重新选择目录。');
      if(entry.busy)return invalid('上一次操作仍在进行。');
      entry.busy=true;entry.time=now;
      try{
        if(op==='choose-files'){
          const paths=await picker.files(entry.draft.folder);
          if(!paths.length)return {cancelled:true};
          entry.draft=selectRepoFiles(entry.draft,paths);return entry.draft;
        }
        if(op!=='confirm-repo')return invalid('未知的项目操作。');
        if(entry.result)return entry.result;
        const projectId=args.projectId===undefined?undefined:string(args.projectId);
        if(projectId&&!rt.catalog.list().some(p=>p.id===projectId))return invalid('项目不存在。');
        if(entry.draft.kind!=='existing'&&!entry.initialized){
          initializeSelected(entry.draft,strings(args.paths));entry.initialized=true;
        }
        const repo=await rt.attach(entry.draft.folder,args.targetRef===undefined?undefined:string(args.targetRef),false,entry.draft.head??undefined);
        if(projectId)rt.catalog.add(projectId,[repo.id],new Set([repo.id]));
        entry.result={repoId:repo.id,name:repo.name,source:repo.trustedHead};return entry.result;
      }finally{entry.busy=false;}
    } catch(error) {
      if(error instanceof RpcError)throw error;
      if(error instanceof GovernanceError&&error.code==='stable_source_unavailable')throw new RpcError('stable_source_unavailable','无法核验选中的稳定源码。请检查稳定入口、快照清单和对应的 Git 工作树。',409);
      if(error instanceof GovernanceError&&error.code==='repository_path')throw new RpcError('repository_path','无法使用此目录。请检查 Git 元数据、子模块是否已初始化，或改选可访问的工作树。',409);
      if(error instanceof Error&&error.message.includes('(-128)'))return {cancelled:true};
      // Return intentional product guidance. Filesystem paths and native command output stay local.
      if(error instanceof CatalogInputError)throw new RpcError('catalog_action_failed',error.message,409);
      if(error instanceof GovernanceError&&error.code==='needs_baseline')throw new RpcError('needs_baseline','请选择要继续维护的产品版本。',409);
      throw new RpcError('catalog_action_failed','未能完成本次操作，请重新核对目录、所选文件和仓库状态。',409);
    }
  };
}
