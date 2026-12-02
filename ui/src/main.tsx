import { createRoot } from 'react-dom/client'
import { Workspace } from './Workspace'
import { Dashboard } from './Dashboard'
import { AgentSettings } from './AgentSettings'
import '@fontsource-variable/inter'
import '@fontsource-variable/noto-sans-sc'
import '@fontsource-variable/roboto-mono'
import './spinner.css'
import './layout.css'
import './control-colors.css'

const brandIcon = new URL('./assets/pararepo-mark.svg?no-inline', import.meta.url).href

function Wordmark() {
  return <span className="product-signature" aria-label="Pararepo">
    <svg aria-hidden="true" width="25" height="26" viewBox="0 0 25 26" fill="none">
      <use href={brandIcon + '#layers'} />
    </svg>
    <span>Pararepo</span>
  </span>
}

function Application() {
  const settings = /^\/settings\/?$/.test(window.location.pathname)
  document.title = settings ? '本机连接设置 · Pararepo' : 'Pararepo · 仓库总览'
  return <>
    <header className="app-header">
      <div className="app-header-inner">
        <Wordmark />
      </div>
    </header>
    <div className="app-main">{settings ? <Workspace><AgentSettings /></Workspace> : <Dashboard />}</div>
  </>
}

const container = document.getElementById('root')
if (container) createRoot(container).render(<Application />)
