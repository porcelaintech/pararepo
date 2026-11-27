import { useEffect, useState } from 'react'
import { decodeOverview, type Overview } from './overview'

export function useOverview() {
  const [state, setState] = useState<{ data: Overview | null; failed: boolean; checkedAt: string | null }>({
    data: null, failed: false, checkedAt: null,
  })
  const [round, setRound] = useState(0)
  const [completedRound, setCompletedRound] = useState(0)
  const [resume, setResume] = useState(0)
  useEffect(() => {
    const reconnect = () => setResume(n => n + 1)
    const visible = () => { if (!document.hidden) reconnect() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('focus', reconnect)
    window.addEventListener('online', reconnect)
    window.addEventListener('pageshow', reconnect)
    return () => {
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('focus', reconnect)
      window.removeEventListener('online', reconnect)
      window.removeEventListener('pageshow', reconnect)
    }
  }, [])
  useEffect(() => {
    const lifetime = new AbortController()
    let version: string | null = null
    let timer: ReturnType<typeof setTimeout>
    async function update() {
      try {
        const path = version ? '/api/overview?since=' + encodeURIComponent(version) : '/api/overview'
        const result = await fetch(path, {
          cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' },
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(version ? 18000 : 8000)]),
        })
        if (!result.ok) throw new Error('Overview unavailable')
        const data = decodeOverview(await result.json())
        version = result.headers.get('X-Pararepo-Overview-Version')
        if (!lifetime.signal.aborted) setState(previous => ({ data, failed: false,
          checkedAt: data.offline ? previous.checkedAt : new Date().toISOString(),
        }))
      } catch {
        version = null
        if (!lifetime.signal.aborted) setState(previous => ({ ...previous, failed: true }))
      } finally {
        if (!lifetime.signal.aborted) {
          setCompletedRound(round)
          timer = setTimeout(update, document.hidden ? 10000 : version ? 0 : 2500)
        }
      }
    }
    void update()
    return () => {
      lifetime.abort()
      clearTimeout(timer)
    }
  }, [round, resume])
  return { ...state, retrying: round !== completedRound, refresh: () => setRound(n => n + 1) }
}
