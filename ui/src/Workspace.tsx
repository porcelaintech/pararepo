import type { ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'
import { LocalSettingsLink } from './AgentSettings'

export function Workspace({ sidebar, children }: { sidebar?: ReactNode; children: ReactNode }) {
  return <div className="catalog-workspace">
    <aside className="catalog-sidebar" aria-label={sidebar ? '项目和仓库' : '页面导航'}>
      <nav aria-label="工作区导航">
        {sidebar ? <LocalSettingsLink /> :
          <a className="shell-settings-link" href="/"><ArrowLeft size={15} aria-hidden="true" />返回总览</a>}
      </nav>
      {sidebar}
    </aside>
    <main className="workspace-content">{children}</main>
  </div>
}
