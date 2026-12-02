import { createRoot } from 'react-dom/client'
import { RefreshCw } from 'lucide-react'
import './desktop-update-button.css'

type DesktopUpdateWindow = Window & {
  webkit?: { messageHandlers?: { pararepoCheckForUpdates?: { postMessage(value: string): void } } }
}

const bridge = (window as DesktopUpdateWindow).webkit?.messageHandlers?.pararepoCheckForUpdates
const container = document.getElementById('desktop-update')
const label = '检查更新'

if (container && bridge) {
  createRoot(container).render(
    <button
      className="desktop-update-button"
      type="button"
      aria-label={label}
      title={label}
      onClick={() => bridge.postMessage('check')}
    >
      <RefreshCw aria-hidden="true" size={18} />
    </button>,
  )
}
