export interface TreeRepo {id:string;name:string}
export interface TreeProject {id:string;name:string;repoIds:string[]}
export interface ProjectTreeItem {name:string;children?:string[];repoId?:string;projectId?:string}
/** Adapt the authority identities to c-tree-3. Each appearance has a distinct tree ID and one shared Repo ID. */
export function projectTreeItems(projects:TreeProject[],repos:TreeRepo[]) {
  const root='catalog';
  const items:Record<string,ProjectTreeItem>=Object.create(null);
  const lookup=new Map(repos.map(r=>[r.id,r]));
  const placed=new Set<string>();
  const top:string[]=[];
  function leaf(repo:TreeRepo,projectId:string|null){
    const key=JSON.stringify(['repo',projectId,repo.id]);items[key]={name:repo.name,repoId:repo.id};return key;
  }
  for (const p of projects) {
    const key=JSON.stringify(['project',p.id]),children:string[]=[];
    for(const id of new Set(p.repoIds)){
      const r=lookup.get(id);if(!r)continue;
      children.push(leaf(r,p.id));placed.add(id);
    }
    items[key]={name:p.name,children,projectId:p.id};top.push(key);
  }
  for(const r of repos)if(!placed.has(r.id))top.push(leaf(r,null));
  items[root]={name:'仓库',children:top};return {root,items};
}
