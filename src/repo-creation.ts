import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { CatalogInputError } from './project-catalog.ts';
import { discoverRepository } from './git.ts';
import { repositoryProject, selectRepositorySource } from './project-workspace.ts';

const execute = promisify(execFile);
const scriptFolder = 'POSIX path of (choose folder with prompt "选择要创建或接入 Repo 的目录")';
const scriptFiles = `on run argv
set picked to choose file with prompt "选择组成第一版的文件" default location (POSIX file (item 1 of argv)) with multiple selections allowed
set paths to {}
repeat with f in picked
set end of paths to POSIX path of f
end repeat
set AppleScript's text item delimiters to ASCII character 0
return paths as text
end run`;

export async function pickRepoFolder():Promise<string> {
  const {stdout}=await execute('/usr/bin/osascript',['-e',scriptFolder]);
  return realpathSync(stdout.replace(/\n$/,''));
}
export async function pickRepoFiles(folder:string):Promise<string[]> {
  const {stdout}=await execute('/usr/bin/osascript',['-e',scriptFiles,folder],{maxBuffer:1024*1024});
  return stdout.replace(/\n$/,'').split('\0').map(p=>relative(folder,p));
}

type FileVersion={path:string;size:number;stamp:string};
function inspectFile(root:string,path:string):FileVersion {
  if (!path || isAbsolute(path) || path.includes('\0') || path.split(sep).some(s=>!s||s==='.'||s==='..'||s.toLowerCase()==='.git'))
    throw new CatalogInputError('文件必须位于所选目录中。');
  const full=join(root,path);
  if (realpathSync(full)!==full)throw new CatalogInputError('所选文件包含链接，请选择原始文件。');
  const st=lstatSync(full,{bigint:true});
  if(!st.isFile())throw new CatalogInputError('请选择普通文件。');
  return {path,size:Number(st.size),stamp:[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.mode].join(':')};
}
function runGit(dir:string,args:string[],stdin?:number|string):string {
  const r=spawnSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=Pararepo','-c','user.email=pararepo@localhost',...args],{
    cwd:dir,env:{...process.env,GIT_DIR:dir,GIT_WORK_TREE:dirname(dir),GIT_INDEX_FILE:join(dir,'index'),GIT_TERMINAL_PROMPT:'0'},
    encoding:'utf8',stdio:[typeof stdin==='number'?stdin:'pipe','pipe','pipe'],input:typeof stdin==='string'?stdin:undefined});
  if(r.status!==0)throw new CatalogInputError('无法准备 Git 基线。');
  return r.stdout.trimEnd();
}

export interface RepoDraft {token:string;folder:string;name:string;kind:'existing'|'empty'|'files';files:FileVersion[];targetRef?:string;head?:string|null}
export function inspectRepoFolder(folder:string):RepoDraft {
  const root=realpathSync(folder);if(!lstatSync(root).isDirectory())throw new CatalogInputError('请选择目录。');
  const { repo: git, workspace, snapshotBase }=selectRepositorySource(root);
  if(!git && existsSync(join(root,'.git')))throw new CatalogInputError('现有 Git 元数据需要核对。');
  const project = workspace ?? (git && repositoryProject(git.root, git.branchRef, git.commonDir));
  const selected = snapshotBase || project?.root === root ? root : workspace?.root ?? git?.root ?? root;
  return {token:randomUUID(),folder:selected,name:project?.name??basename(git?.root??root),kind:git?'existing':readdirSync(root).filter(x=>x!=='.DS_Store').length?'files':'empty',files:[],...snapshotBase&&{head:snapshotBase}};
}
export function selectRepoFiles(draft:RepoDraft,paths:string[]):RepoDraft {
  if(draft.kind!=='files')throw new CatalogInputError('当前目录无需选择首版文件。');
  return {...draft,files:[...new Set(paths)].sort().map(p=>inspectFile(draft.folder,p))};
}

/** Build the complete Git metadata off to the side. Existing work files are never staged or rewritten in place. */
export function initializeSelected(draft:RepoDraft, paths:string[]) {
  if(draft.kind==='existing')throw new CatalogInputError('已有仓库应直接接入。');
  const root=realpathSync(draft.folder), selected=[...new Set(paths)].sort();
  if(root!==draft.folder||discoverRepository(root,{existingOnly:true})||existsSync(join(root,'.git')))throw new CatalogInputError('目录的仓库归属已变化，请重新选择。');
  if(draft.kind==='empty' && (selected.length||readdirSync(root).some(x=>x!=='.DS_Store')))throw new CatalogInputError('目录内容已变化，请重新选择。');
  if(draft.kind==='files'&&!selected.length)throw new CatalogInputError('请勾选首版文件。');
  const originals=new Map(draft.files.map(f=>[f.path,f]));
  for(const path of selected)if(originals.get(path)?.stamp!==inspectFile(root,path).stamp)throw new CatalogInputError('文件已变化，请重新确认首版范围。');
  const tmp=join(root,'.pararepo-prepare-'+randomUUID());
  mkdirSync(tmp,{mode:0o700});
  try {
    // A separate index and object database prevent staging unrelated files.
    runGit(tmp,['init','--quiet','--template=','--initial-branch=main']);
    runGit(tmp,['config','core.worktree','..']);
    for(const path of selected){
      const fd=openSync(join(root,path),constants.O_RDONLY|constants.O_NOFOLLOW);
      try{
        const hash=runGit(tmp,['hash-object','-w','--stdin'],fd);
        const mode=(fstatSync(fd).mode&0o111)?'100755':'100644';
        if(inspectFile(root,path).stamp!==originals.get(path)!.stamp)throw new CatalogInputError('文件在读取期间发生变化，请重试。');
        runGit(tmp,['update-index','--add','--cacheinfo',mode,hash,path]);
      }finally{closeSync(fd);}
    }
    if(selected.length){
      const tree=runGit(tmp,['write-tree']);
      const commit=runGit(tmp,['commit-tree',tree,'-m','建立已确认的首版基线']);
      runGit(tmp,['update-ref','refs/heads/main',commit,'0'.repeat(commit.length)]);
    }
    // Publish a fully formed repository in a single rename, on the same volume.
    // Contending Pararepo creators cannot publish competing first baselines.
    const lock=join(root,'.pararepo-init.lock');
    const reservation=openSync(lock,'wx',0o600);
    try{
      const dest=join(root,'.git');
      if(lstatSync(dest,{throwIfNoEntry:false})||discoverRepository(root,{existingOnly:true}))throw new CatalogInputError('目录的仓库归属已变化，请重新选择。');
      if(draft.kind==='empty'&&readdirSync(root).some(x=>x!==basename(tmp)&&x!==basename(lock)&&x!=='.DS_Store'))throw new CatalogInputError('目录内容已变化，请重新选择。');
      for(const path of selected)if(inspectFile(root,path).stamp!==originals.get(path)!.stamp)throw new CatalogInputError('文件已变化，请重新确认首版范围。');
      renameSync(tmp,dest);
    }finally{closeSync(reservation);unlinkSync(lock);}
  }finally{rmSync(tmp,{recursive:true,force:true});}
}
