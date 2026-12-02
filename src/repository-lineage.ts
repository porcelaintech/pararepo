import { readFileSync } from 'node:fs';
import { sharedTaskOriginPath } from './remote-ops.ts';
import { repositoryLineageLabels } from './lineage-labels.ts';
import { engineeringNodes } from './lineage-events.ts';
import { getReceipt } from './workspaces.ts';
import type { LocalRuntime } from './local.ts';

import type { LineagePage } from './store.ts';
export type { LineagePage } from './store.ts';
type Commit = string | null;
type Origin = { kind: 'commit'; oid: string } | { kind: 'empty' } | { kind: 'unknown' };
const origin = (base: Commit | undefined): Origin => typeof base === 'string' ? {kind:'commit', oid:base}
  : base === null ? {kind:'empty'} : {kind:'unknown'};

export function repositoryLineage(rt: LocalRuntime, page: LineagePage) {
  const {repoId, before} = page;
  const root = rt.db.prepare('SELECT cwd,shared FROM roots WHERE id=?').get(repoId);
  if (!root) return null;
  const view = rt.store.repositoryLineage(page, true, repositoryLineageLabels(String(root.cwd)));
  const {active, batches} = view;
  const ids = [...new Set([...active.map(task => task.matrixId),
    ...batches.flatMap(batch => batch.members.map(task => task.matrixId))])];
  const bindings = new Map<string, Commit>();
  if (ids.length) {
    const rows = rt.db.prepare('SELECT matrixId,base FROM bindings WHERE repoId=? AND matrixId IN (SELECT value FROM json_each(?))')
      .all(repoId, JSON.stringify(ids));
    for (const row of rows) bindings.set(String(row.matrixId), row.base === null ? null : String(row.base));
  }
  for (const id of ids) {
    if (bindings.has(id)) continue;
    try {
      const start = JSON.parse(readFileSync(sharedTaskOriginPath(rt.home, repoId, id), 'utf8'));
      if (start.base === null || typeof start.base === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(start.base))
        bindings.set(id, start.base);
    } catch { /* Older and locally registered tasks can lack a shared start. */ }
  }
  let pendingClaim: string | undefined;
  const publication = view.publicationClaim;
  if (!root.shared && publication) {
    try {
      if (getReceipt(String(root.cwd),'local-' + publication)) pendingClaim = publication;
    } catch { /* Keep the recorded queue state if Git is unavailable. */ }
  }
  const keys = new Map(active.map(({matrixId,digest}) => ['submitted-source:' + digest + ':' + repoId, matrixId]));
  const submitted = new Map<string,string>();
  if (keys.size) {
    const rows = rt.db.prepare('SELECT id,data FROM journal WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify([...keys.keys()]));
    for (const row of rows) {
      const oid: unknown = JSON.parse(String(row.data));
      if (typeof oid === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) submitted.set(keys.get(String(row.id))!, oid);
    }
  }
  const {observedAt} = view;
  return {
    repoId, observedAt,
    timeline: engineeringNodes(rt.home,repoId,view.history!,batches,active,observedAt),
    trustedHead: view.trustedHead,
    nextBefore: view.nextBefore,
    active: before === undefined ? active.map(({digest: _digest, claimId, ...task}) => ({
      ...task,
      origin: origin(bindings.get(task.matrixId)),
      submittedOid: submitted.get(task.matrixId) ?? task.request?.candidateOid,
      ...(pendingClaim && claimId === pendingClaim && {receiptPending:true}),
    })) : [],
    batches: batches.map(batch => ({...batch, members: batch.members.map(task => ({
      ...task, origin: origin(bindings.get(task.matrixId)),
    }))})),
  };
}
