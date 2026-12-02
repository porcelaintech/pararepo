export const hostIds = ['codex', 'claude', 'deepseek'] as const
export type HostId = (typeof hostIds)[number]
export type ConnectionAction = 'connect' | 'disconnect' | 'allow-always'
export type HostStatus = 'not_installed' | 'available' | 'partial' | 'awaiting_host' | 'connected' | 'conflict'
const statuses: readonly string[] = ['not_installed', 'available', 'partial', 'awaiting_host', 'connected', 'conflict']

export interface AgentHost {
  id: HostId
  name: string
  installed: boolean
  configured: boolean
  connected: boolean
  status: HostStatus
  detail?: string
  lastSeenAt?: string
}

export interface Connections {
  hosts: AgentHost[]
  csrfToken: string
}

export function isLoopbackHostname(raw: string): boolean {
  const name = raw.toLowerCase()
  return name === 'localhost' || name === '[::1]' || name === '::1' ||
    (/^127(?:\.\d{1,3}){3}$/.test(name) && name.split('.').every(n => Number(n) <= 255))
}

export function decodeConnections(value: unknown): Connections {
  if (value === null || typeof value !== 'object') throw new Error('本机连接状态无法读取。')
  const data = value as Partial<Connections>
  if (typeof data.csrfToken !== 'string' || !data.csrfToken || !Array.isArray(data.hosts) ||
      !data.hosts.every(h => h && hostIds.includes(h.id) && typeof h.name === 'string' &&
      typeof h.configured === 'boolean' && typeof h.connected === 'boolean' && typeof h.installed === 'boolean' &&
      statuses.includes(h.status) && (h.detail === undefined || typeof h.detail === 'string')) ||
      new Set(data.hosts.map(h => h.id)).size !== data.hosts.length) {
    throw new Error('本机服务返回了无法识别的 Agent 状态。')
  }
  return { csrfToken: data.csrfToken, hosts: data.hosts }
}

export async function discoverConnections(signal?: AbortSignal): Promise<Connections> {
  const response = await fetch('/api/local/agents', {
    method: 'GET', headers: { Accept: 'application/json' },
    cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', signal,
  })
  if (!response.ok) throw new Error('暂时无法读取本机连接设置，请重新检测。')
  return decodeConnections(await response.json())
}

export async function changeConnection(host: HostId, action: ConnectionAction, csrf: string) {
  const response = await fetch('/api/local/agents/' + host + '/' + action, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Pararepo-CSRF': csrf },
    mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(host === 'deepseek' ? 125000 : 30000), body: '{}',
  })
  if (response.ok) return
  const result = await response.json().catch(() => null)
  const message = typeof result?.error?.message === 'string' ? result.error.message : ''
  throw new Error(message || '本机服务没有确认这次操作，请检查当前连接状态。')
}

export function allowedActions(host: AgentHost): ConnectionAction[] {
  if (host.status === 'conflict') return []
  if (host.status === 'partial') return host.installed ? ['connect', 'disconnect'] : ['disconnect']
  if (host.id === 'codex' && host.installed && host.configured && (host.status === 'awaiting_host' || host.status === 'connected')) {
    return ['allow-always', 'disconnect']
  }
  if (host.configured) return ['disconnect']
  return host.installed ? ['connect'] : []
}

export function hostStatusText(host: AgentHost): string {
  if (host.status === 'conflict') return '配置有冲突'
  if (host.status === 'partial') return '配置未完成'
  if (!host.installed) return '未检测到 Agent'
  if (host.configured && host.connected) return '已验证连通'
  if (host.configured) return '已配置，待验证'
  return '可连接'
}
