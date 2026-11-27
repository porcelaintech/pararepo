import './tree-theme.css'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ContextMenu } from '@base-ui/react/context-menu'
import { RenameRepository } from './RenameRepository'
import { Tree, TreeItem, TreeItemLabel } from '@/components/reui/tree'
import { hotkeysCoreFeature, syncDataLoaderFeature } from '@headless-tree/core'
import { useTree } from '@headless-tree/react'
import { FileIcon, FolderIcon, FolderOpenIcon } from 'lucide-react'
import { projectTreeItems, type ProjectTreeItem, type TreeProject, type TreeRepo } from './project-tree-data'

const indent = 20

interface Props {
  projects: TreeProject[]
  repos: TreeRepo[]
  independent: boolean
  current?: string
  select: (id:string)=>void
  rename?: (id:string,name:string)=>Promise<void>
}

export function RepositoryTree({projects,repos,independent,current,select,rename}:Props) {
  const [editing, setEditing] = useState<TreeRepo | null>(null)
  // The same Repo may have multiple appearances. Selection uses its authority ID.
  const data = useMemo(()=>{
    const result=projectTreeItems(projects,repos)
    if(independent) {
      result.items['standalone']={name:'独立需求',repoId:'standalone'}
      result.items[result.root].children!.push('standalone')
    }
    return result
  },[projects,repos,independent])
  const latest=useRef(data)
  const structure=JSON.stringify(data.items)
  const applied=useRef(structure)
  const tree=useTree<ProjectTreeItem>({
    initialState:{expandedItems: Object.keys(data.items).filter(id=>data.items[id].projectId)},
    indent,rootItemId:data.root,
    getItemName:item=>item.getItemData().name,
    isItemFolder:item=>!!item.getItemData().projectId,
    dataLoader:{
      getItem:id=>latest.current.items[id],
      getChildren:id=>latest.current.items[id]?.children??[],
    },
    features:[syncDataLoaderFeature,hotkeysCoreFeature],
  })
  useLayoutEffect(()=>{
    if(applied.current===structure)return
    latest.current=data
    applied.current=structure
    tree.rebuildTree()
  },[tree,data,structure])
  return <div className="mx-auto w-full grow place-self-start lg:w-xs">
    <Tree className="relative before:absolute before:inset-0 before:-ms-1 before:bg-[repeating-linear-gradient(to_right,transparent_0,transparent_calc(var(--tree-indent)-1px),var(--border)_calc(var(--tree-indent)-1px),var(--border)_calc(var(--tree-indent)))]"
      indent={indent} tree={tree} aria-label="Project 和 Repo">
      {tree.getItems().map(item=>{
        const repoId=item.getItemData().repoId
        const canRename = rename && repoId && repoId !== 'standalone'
        const row = <TreeItem key={item.getId()} item={item}
          render={canRename ? <ContextMenu.Trigger render={<button type="button"/>}/> : undefined}
          data-selected={Boolean(repoId && current===repoId)}
          aria-current={repoId && current===repoId ? 'page' : undefined}
          onClickCapture={()=>{if(repoId)select(repoId)}}
          onKeyDownCapture={event=>{if(repoId && (event.key==='Enter'||event.key===' ')){event.preventDefault();select(repoId)}}}>
          <TreeItemLabel className="before:bg-background relative before:absolute before:inset-x-0 before:-inset-y-0.5 before:-z-10">
            <span className="flex min-w-0 items-center gap-2">
              {item.isFolder() ? item.isExpanded()
                ? <FolderOpenIcon className="text-muted-foreground pointer-events-none size-4"/>
                : <FolderIcon className="text-muted-foreground pointer-events-none size-4"/>
                : <FileIcon className="text-muted-foreground pointer-events-none size-4"/>}
              <span className="truncate" title={item.getItemName()}>{item.getItemName()}</span>
            </span>
          </TreeItemLabel>
        </TreeItem>
        if (!canRename) return row
        return <ContextMenu.Root key={item.getId()}>
          {row}
          <ContextMenu.Portal>
            <ContextMenu.Positioner className="z-50">
              <ContextMenu.Popup className="repo-context-menu" aria-label="仓库操作">
                <ContextMenu.Item className="catalog-menu-option" onClick={()=>setEditing({id:repoId,name:item.getItemName()})}>重命名</ContextMenu.Item>
              </ContextMenu.Popup>
            </ContextMenu.Positioner>
          </ContextMenu.Portal>
        </ContextMenu.Root>
      })}
    </Tree>
    {editing && rename && <RenameRepository repo={editing} rename={rename} close={()=>setEditing(null)}/>}
  </div>
}
