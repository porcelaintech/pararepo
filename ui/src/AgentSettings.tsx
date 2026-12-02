import { Check, Circle, Clock3, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { allowedActions, changeConnection, discoverConnections, isLoopbackHostname } from './agent-connections'
import type { AgentHost, Connections, ConnectionAction, HostId, HostStatus } from './agent-connections'
import { Spinner } from './vendor/shadcn/spinner'
import './settings.css'

const statusIcons = {available: Circle, not_installed: Circle, awaiting_host: Clock3, partial: TriangleAlert, connected: Check, conflict: TriangleAlert}
const changingLabel: Record<ConnectionAction, string> = {
  connect: '正在连接', disconnect: '正在断开', 'allow-always': '正在保存授权',
}

const local = () => isLoopbackHostname(window.location.hostname)
const status: Record<HostStatus, string> = {
  available: '未连接', not_installed: '未安装', awaiting_host: '已配置，待验证',
  partial: '配置未完成', connected: '已验证连通', conflict: '配置有冲突',
}

function Glyph({ icon, size = 20 }: { icon: HostId | 'refresh' | 'settings'; size?: number }) {
  const shapes = {
    codex: <><path d="m5 7 5 5-5 5" /><path d="M13 17h6" /></>,
    claude: <><path d="m12 3 .3 6M17.9 5.1l-3.5 4.8M20.7 11l-5.9.8M19.4 17.1l-5.1-3.2M13.8 20.7l-1.3-5.8M7 19.6l3.3-5.1M3.3 14l5.8-1.5M4.4 7l5 3.4" /></>,
    deepseek: <><path d="M3 10c3-3 5-3 8 0s5 3 10-1M3 15c3-3 5-3 8 0s5 3 10-1" /></>,
    refresh: <><path d="M20 5v5h-5" /><path d="M19.5 10a7.6 7.6 0 1 0-.9 6" /></>,
    settings: <><path d="M4 7h6m5 0h5M4 17h3m5 0h8" /><circle cx="12.5" cy="7" r="2.5" /><circle cx="9.5" cy="17" r="2.5" /></>,
  }
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">{shapes[icon]}</svg>
}

export function LocalSettingsLink() {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    if (!local()) return
    const controller = new AbortController()
    fetch('/settings', {method:'HEAD',cache:'no-store',
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(8000)])})
      .then(response => { if (response.ok && !controller.signal.aborted) setAvailable(true) }).catch(() => {})
    return () => controller.abort()
  }, [])
  return available ? <a href="/settings" className="shell-settings-link" aria-current={/^\/settings\/?$/.test(location.pathname) ? 'page' : undefined}>
    <Glyph icon="settings" size={16} /><span>本机连接设置</span>
  </a> : null
}

type Confirmation = { host: AgentHost; action: ConnectionAction; trigger: HTMLButtonElement }
type ActionFeedback = { role: 'alert' | 'status'; message: string }
function actionLabel(host: AgentHost, action: ConnectionAction) {
  if (action === 'allow-always') return '始终允许'
  return action === 'disconnect' ? '断开' : host.status === 'partial' ? '补全连接' : '连接'
}
function actionName(host: AgentHost, action: ConnectionAction) {
  if (action === 'allow-always') return '始终允许 Codex 使用 Pararepo 工具'
  if (action === 'disconnect') return '断开连接 ' + host.name
  if (host.status === 'partial') return '补全连接 ' + host.name
  return actionLabel(host, action) + ' ' + host.name
}

function ConfirmConnection({ request, close, confirm }: {
  request: Confirmation; close: () => void; confirm: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const title = useId(), description = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    cancel.current?.focus()
    return () => { dialog.close(); request.trigger.focus() }
  }, [request])
  return <dialog ref={ref} data-action={request.action} role="alertdialog" className="agent-confirm" aria-labelledby={title} aria-describedby={description}
    onCancel={event => { event.preventDefault(); close() }}>
    <h2 id={title}>{actionName(request.host, request.action)}？</h2>
    <p id={description}>
      {request.host.id === 'deepseek' && '请先打开一次 DeepSeek Harness，再完全退出。'}
      {request.action === 'connect' && '为当前用户添加仓库工具和会话配置。'}
      {request.action === 'disconnect' && '移除此 Agent 的 Pararepo 配置，保留仓库与历史记录。'}
      {request.action === 'allow-always' && '授权会保存在当前用户的 Codex 设置中，适用于各个对话。本机 Pararepo 工具（包括写入操作）将默认免于重复确认。单个工具已有的审批设置优先。其他服务使用各自的设置。'}
    </p>
    <div className="agent-confirm-actions">
      <button type="button" className="agent-action" ref={cancel} onClick={close}>取消</button>
      <button type="button" className="agent-action agent-action-primary" onClick={confirm}>确认</button>
    </div>
  </dialog>
}

export function AgentSettings() {
  const [data, setData] = useState<Connections | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [checking, setChecking] = useState(false)
  const [pending, setPending] = useState<Confirmation | null>(null)
  const [busy, setBusy] = useState<{ id: HostId; action: ConnectionAction } | null>(null)
  const [feedback, setFeedback] = useState<Partial<Record<HostId, ActionFeedback>>>({})
  const writing = useRef(false)
  const mounted = useRef(false)
  const lastRead = useRef(0)

  const refresh = useCallback(async () => {
    if (!local()) return
    const sequence = ++lastRead.current
    setChecking(true)
    try {
      const next = await discoverConnections(AbortSignal.timeout(12000))
      if (mounted.current && sequence === lastRead.current) {
        setData(next)
        setReadFailed(false)
      }
      return next
    } catch {
      if (mounted.current && sequence === lastRead.current) setReadFailed(true)
    } finally {
      if (mounted.current && sequence === lastRead.current) setChecking(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const onFocus = () => { if (!writing.current) void refresh() }
    window.addEventListener('focus', onFocus)
    return () => {
      mounted.current = false
      ++lastRead.current
      window.removeEventListener('focus', onFocus)
    }
  }, [refresh])

  async function perform({host, action}: Confirmation) {
    setPending(null)
    if (!data || !local() || readFailed || writing.current) return
    writing.current = true
    setBusy({ id: host.id, action })
    setFeedback(previous => ({ ...previous, [host.id]: undefined }))
    let failure = ''
    try {
      await changeConnection(host.id, action, data.csrfToken)
    } catch (e) {
      failure = e instanceof Error && e.name === 'Error' ? e.message : action === 'allow-always'
        ? 'Codex 未确认这次授权。可以再次选择“始终允许”。' : '操作结果待核实，请重新检测。'
    }
    if (action !== 'allow-always') {
      const next = await refresh()
      const item = next?.hosts.find(h => h.id === host.id)
      if (!failure && (!item || (action === 'connect' ? !item.configured : item.configured || item.status === 'partial'))) {
        failure = '配置变更尚未确认，请重新检测。'
      }
    }
    if (mounted.current) {
      if (failure) setFeedback(previous => ({ ...previous, [host.id]: {role: 'alert', message: failure} }))
      else if (action === 'allow-always') setFeedback(previous => ({
        ...previous, [host.id]: {role: 'status', message: 'Codex 已确认保存 Pararepo 的“始终允许”设置。'},
      }))
      setBusy(null)
    }
    writing.current = false
  }

  return <section className="agents-page" aria-labelledby="agent-page-title">
    <header className="agents-header">
      <h1 id="agent-page-title">本机连接设置</h1>
      {local() && <button type="button" className="agent-refresh" disabled={!!busy || checking}
        onClick={() => void refresh()} aria-busy={checking}>
        {checking ? <Spinner aria-hidden="true" className="size-[15px]"/> : <Glyph icon="refresh" size={15}/>}
        {checking ? '检测中' : '重新检测'}
      </button>}
    </header>
    {!local() ? <p role="status" className="agents-notice">仅限本机访问。</p> : <>
      {readFailed && <p role="alert" className="agents-notice">{data ? '读取失败，显示上次检测结果。' : '无法读取本机连接，请重新检测。'}</p>}
      {!data && !readFailed && <p role="status" className="agents-notice loading-status"><Spinner aria-hidden="true"/>正在检测本机 Agent…</p>}
      {data && (data.hosts.length ? <ul className="agent-list" aria-label="Agent 列表">
        {data.hosts.map(host => {
          const changing = busy?.id === host.id
          const result = feedback[host.id]
          const note = host.status === 'conflict' ? host.detail : undefined
          const hint = result?.role !== 'alert' && host.status === 'awaiting_host' ? '在新会话中启用或信任连接。' : undefined
          const label = changing ? changingLabel[busy.action] : status[host.status]
          const StatusIcon = statusIcons[host.status]
          return <li className="agent-row" key={host.id} aria-label={host.name}>
            <div className="agent-mark"><Glyph icon={host.id} size={22} /></div>
            <div className="agent-identity" title={[host.name, label, hint, note].filter(Boolean).join(' · ')}>
              <h2>{host.name}</h2>
              <span className="agent-status" data-status={host.status} role="status">
                {changing ? <Spinner aria-hidden="true" className="size-3"/> : <StatusIcon size={12} aria-hidden="true"/>}{label}
              </span>
              {hint && <small>{hint}</small>}
              {note && <p className="agent-issue">{note}</p>}
            </div>
            <div className="agent-controls">{allowedActions(host).map(action =>
              <button type="button" key={action}
                className="agent-action"
                aria-label={actionName(host, action)}
                disabled={!!busy || checking || readFailed}
                onClick={event => setPending({ host, action, trigger:event.currentTarget })}>
                {actionLabel(host, action)}
              </button>)}</div>
            {result && <p className="agent-issue col-span-full" role={result.role}>{result.message}</p>}
          </li>
        })}
      </ul> : <p className="agents-notice">未发现 Agent。</p>)}
    </>}
    {pending && <ConfirmConnection request={pending} close={() => setPending(null)} confirm={() => void perform(pending)} />}
  </section>
}
