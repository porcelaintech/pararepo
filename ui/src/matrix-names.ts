import { isAcceptedIn, matrixStageName, timeLabel, type Matrix, type Repository, type RequestRecord } from './overview.ts'

export interface MatrixChoice {
  label: string
  members: Matrix[]
}

export type MatrixNames = Map<string, MatrixChoice>

function goalHints(members: Matrix[]): Map<string, string> {
  const goals = [...new Set(members.map(m => m.goal?.trim() || m.title))]
  const hints = new Map<string, string>()
  if (goals.length < 2) return hints
  for (const goal of goals) {
    if (goal === members[0].title) { hints.set(goal, ''); continue }
    // Prefer an intact, distinctive phrase actually found in the user's goal.
    const phrases = goal.split(/[，。；;\n]+/u).map(t => t.trim()).filter(Boolean).sort((a,b) => a.length - b.length)
    const phrase = phrases.find(t => t !== members[0].title && goals.every(other => other === goal || !other.includes(t))) || goal
    const chars = Array.from(phrase)
    let hint = phrase
    if (chars.length > 22) {
      // Keep context around a distinguishing passage. Never invent a product difference.
      for (let from = 0; from + 15 <= chars.length; from++) {
        const excerpt = chars.slice(from, from + 15).join('')
        if (goals.every(other => other === goal || !other.includes(excerpt))) {
          hint = (from ? '…' : '') + excerpt + (from + 15 < chars.length ? '…' : '')
          break
        }
      }
    }
    hints.set(goal, hint)
  }
  return hints
}

function distinctTime(timestamp: string) {
  const parsed = new Date(timestamp)
  if (!Number.isFinite(parsed.valueOf())) return ''
  return timeLabel(timestamp) + ':' + String(parsed.getSeconds()).padStart(2, '0')
}

export const queuePosition = (q: RequestRecord) => q.state === 'claimed' ? '已认领'
  : typeof q.eligiblePosition === 'number' ? '候补第 ' + q.eligiblePosition + ' 位' : '登记序 ' + q.sequence

/** The first row anchors the group's entry on the board; the original identities stay selectable. */
export function matrixNames(rows: Matrix[], repos: Repository[], repoId?: string, requests: RequestRecord[] = []): MatrixNames {
  const names = new Map<string, MatrixChoice>()
  const byTitle = new Map<string, Matrix[]>()
  const knownRepos = new Map(repos.map(r => [r.id, r.name]))
  for (const m of rows) {
    const group = byTitle.get(m.title)
    if (group) group.push(m)
    else byTitle.set(m.title, [m])
  }
  const facts: ((m: Matrix) => string)[] = [
    m => {
      const others = m.repoIds.filter(id => id !== repoId).map(id => knownRepos.get(id)).filter(Boolean).sort()
      return others.join('、') || (m.repoIds.length ? '本仓' : '独立调研')
    },
    m => ({research:'研究结果', repo_accepted:'代码接收', release:'发布归档'}[m.target] || ''),
    m => '修订 ' + m.revision,
    m => matrixStageName(m),
    m => repoId ? (isAcceptedIn(m, repoId) ? '已接收' : '尚未接收') : '',
    m => { const q = requests.find(r => r.matrixId === m.id); return q ? queuePosition(q) : '' },
    m => timeLabel(m.createdAt),
    m => distinctTime(m.createdAt),
    m => timeLabel(m.updatedAt),
    m => distinctTime(m.updatedAt),
  ]
  function record(members: Matrix[], hints: string[], fact: number) {
    if (members.length > 1 && fact < facts.length) {
      const goals = fact === -1 ? goalHints(members) : null
      const parts = new Map<string, Matrix[]>()
      for (const m of members) {
        const value = goals ? goals.get(m.goal?.trim() || m.title) || '' : facts[fact](m)
        const part = parts.get(value)
        if (part) part.push(m)
        else parts.set(value, [m])
      }
      if (parts.size > 1) {
        for (const [value, part] of parts) record(part, value ? [...hints, value] : hints, fact + 1)
        return
      }
      record(members, hints, fact + 1)
      return
    }
    // Put the disambiguator first so it remains visible on a narrow screen.
    const label = [...hints, members[0].title].join(' · ') + (members.length > 1 ? ' ×' + members.length : '')
    const choice = {members, label}
    for (const m of members) names.set(m.id, choice)
  }
  for (const members of byTitle.values()) record(members, [], -1)
  return names
}

/** A mixed group must never appear entirely under “在用版未包含”, even across the recent/history cutoff. */
export function mixedVersionGroups(names: MatrixNames, gaps: { matrixId: string; revision: number }[]) {
  const missing = new Set(gaps.map(g => JSON.stringify([g.matrixId, g.revision])))
  const groups = new Map<string, number>()
  for (const entry of new Set(names.values())) {
    if (entry.members.length < 2) continue
    const count = entry.members.filter(m => missing.has(JSON.stringify([m.id, m.revision]))).length
    if (count > 0 && count < entry.members.length) groups.set(entry.members[0].id, count)
  }
  return groups
}
