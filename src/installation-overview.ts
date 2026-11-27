// The public overview only exposes the frozen scope and checksums. Service,
// application and archive paths stay in the operator's original receipt.
import {readFileSync} from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {canonical, digestBytes, safeId} from './profile.ts'
import type {GovernanceStore} from './store.ts'

type Overview = ReturnType<GovernanceStore['getOverview']>
interface Task {matrixId:string;revision:number;title:string}
interface Summary {
  evidenceId:string
  observedAt:string
  dmgSha256:string
  manifestSha256:string
  received:Task[]
  excluded:Task[]
}

const digest = (s:unknown): s is string => typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
function tasks(value:unknown): Task[] | null {
  if (!Array.isArray(value)) return null
  const result:Task[]=[]
  for(const item of value) {
    if (!item || typeof item.matrixId!=='string' || !Number.isSafeInteger(item.revision) || item.revision<1 ||
        typeof item.title!=='string') return null
    result.push({matrixId:item.matrixId,revision:item.revision,title:item.title})
  }
  return result
}

export function installationSummaries(home:string, data:Pick<Overview,'matrices'|'artifacts'>) {
  const summaries=new Map<string,Summary>()
  const artifacts=new Map(data.artifacts.map(a=>[a.id,a]))
  for (const m of data.matrices) {
    const delivery=m.delivery
    if (m.target!=='release' || !delivery || !digest(delivery.evidenceId)) continue
    const file=delivery.evidenceId+'.json'
    const output=delivery.outputs.find(o=>o.kind==='file' && basename(o.reference)===file)
    if (!output) continue
    const releaseId=basename(dirname(output.reference))
    if (!safeId(releaseId)) continue
    const dir=join(home,'releases','records',releaseId)
    if (output.reference!==join(dir,file)) continue
    try {
      if (readFileSync(join(dir,'installed.ref'),'utf8')!==delivery.evidenceId) continue
      const bytes=readFileSync(join(dir,file))
      if (digestBytes(bytes)!==delivery.evidenceId) continue
      const proof=JSON.parse(bytes.toString('utf8'))
      if (proof.releaseId!==releaseId || proof.matrixId!==m.id || proof.revision!==m.revision ||
          !digest(proof.releaseDigest) || !digest(proof.dmgSha256) || !digest(proof.manifestSha256) ||
          typeof proof.observedAt!=='string' || !Number.isFinite(Date.parse(proof.observedAt)) ||
          readFileSync(join(dir,'frozen.ref'),'utf8')!==proof.releaseDigest) continue
      for(const [repo,source] of Object.entries(delivery.sources)) {
        const id=digestBytes(canonical([proof.releaseDigest,repo]))
        const a=artifacts.get(id), scope=proof.coverage?.[repo]
        if (!a || a.repoId!==repo || a.source!==source || proof.sources?.[repo]!==source || scope?.head!==source) continue
        const received=tasks(scope.received), excluded=tasks(scope.excluded)
        if (received && excluded) summaries.set(id,{
          evidenceId:delivery.evidenceId,observedAt:proof.observedAt,
          dmgSha256:proof.dmgSha256,manifestSha256:proof.manifestSha256,received,excluded,
        })
      }
    } catch {
      // A missing or stale receipt does not invalidate the underlying source archive.
    }
  }
  return summaries
}
