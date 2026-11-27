import type { Artifact, DesktopReceipt, InstalledTask } from './overview.ts'

export function releaseCounts(artifact: Artifact) {
  const receipt = artifact.installation
  return receipt ? '共收录 ' + receipt.received.length + ' 项 · 锁定时未收录 ' + receipt.excluded.length + ' 项' : null
}

export function compareReceived(previous: Artifact, selected: Artifact) {
  if (previous.repoId !== selected.repoId || !previous.installation || !selected.installation) return null
  const old = new Map(previous.installation.received.map(task => [task.matrixId, task]))
  const current = new Map(selected.installation.received.map(task => [task.matrixId, task]))
  const added: InstalledTask[] = []
  const revised: {before: InstalledTask; after: InstalledTask}[] = []
  const previousOnly: InstalledTask[] = []
  for (const [id, task] of current) {
    const before = old.get(id)
    if (!before) added.push(task)
    else if (before.revision !== task.revision) revised.push({before, after:task})
  }
  for (const [id, task] of old) if (!current.has(id)) previousOnly.push(task)
  return {added, revised, previousOnly}
}

type ReceiptEntry = { task: InstalledTask; status: 'received' | 'excluded' }

function receiptEntries(receipt: DesktopReceipt): ReceiptEntry[] {
  return [
    ...receipt.received.map(task => ({task, status: 'received' as const})),
    ...receipt.excluded.map(task => ({task, status: 'excluded' as const})),
  ]
}

function matches({task}: ReceiptEntry, needle: string) {
  return task.title.toLocaleLowerCase().includes(needle) || task.matrixId.toLocaleLowerCase().includes(needle)
}

export function findReleaseContents(receipt: DesktopReceipt, query: string) {
  const needle = query.trim().toLocaleLowerCase()
  return receiptEntries(receipt).filter(entry => matches(entry, needle))
}

export function compareReleaseLookup(previous: Artifact, selected: Artifact, query: string) {
  if (previous.repoId !== selected.repoId || !previous.installation || !selected.installation || !query.trim()) return []
  const needle = query.trim().toLocaleLowerCase()
  const old = new Map(receiptEntries(previous.installation).map(entry => [entry.task.matrixId, entry]))
  const current = new Map(receiptEntries(selected.installation).map(entry => [entry.task.matrixId, entry]))
  const ids = new Set([...current.keys(), ...old.keys()])
  return [...ids].flatMap(id => {
    const before = old.get(id)
    const after = current.get(id)
    if (!(before && matches(before, needle)) && !(after && matches(after, needle))) return []
    return [{id, title: (after ?? before)!.task.title, before, after}]
  })
}
