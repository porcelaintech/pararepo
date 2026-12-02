import test from 'node:test'
import assert from 'node:assert/strict'
import { GovernanceStore } from '../src/store.ts'
import { matrixNames, mixedVersionGroups } from '../ui/src/matrix-names.ts'
import { activityElapsed, activityLabel, developmentProgress, baselineSummary, decodeOverview, isAcceptedIn, isFinished, matrixStageName, stageName, workflowIssue, workPhase, workspaceSections, type Matrix } from '../ui/src/overview.ts'

import {
  allowedActions, decodeConnections, hostStatusText, isLoopbackHostname,
  type AgentHost,
} from '../ui/src/agent-connections.ts'

test('dashboard understands the production overview and keeps one identity for a cross-repo demand', () => {
  const store = new GovernanceStore(':memory:')
  try {
    const a = store.registerRepo({ name: 'Web', authority: 'test-web', observedHead: 'external' })
    const b = store.registerRepo({ name: 'Service', authority: 'test-api' })
    store.createMatrix({ id: 'export', title: 'Export selected month', repoIds: [a.id, b.id] })
    store.createMatrix({ id: 'research', title: 'Decide the reporting range', repoIds: [], target: 'research' })
    const model = decodeOverview(store.getOverview())
    assert.equal(model.matrices.length, 2)
    const demand = model.matrices.find(m => m.id === 'export')!
    assert.deepEqual(new Set(demand.repoIds), new Set([a.id, b.id]))
    assert.equal(model.repos.find(r => r.id === a.id)?.trustedHead, null)
    assert.equal(isAcceptedIn(demand, a.id), false)
    assert.equal(isFinished({ ...demand, stage: 'accepted' }), false)
    assert.equal(isFinished({ ...demand, stage: 'delivered' }), true)
    assert.deepEqual(model.matrices.find(m => m.id === 'research')?.repoIds, [])
  } finally {
    store.close()
  }
})

test('missing observations stay unavailable; an older response can omit artifacts', () => {
  assert.throws(() => decodeOverview({ error: { code: 'unavailable' } }))
  assert.throws(() => decodeOverview({ repos: [{}], matrices: [], queue: [] }))
  assert.deepEqual(decodeOverview({ repos: [], matrices: [], queue: [] }).artifacts, [])
  assert.equal(stageName('future-stage'), '阶段待核实')
})

test('a waiting decision and a failed verification remain distinct while its sibling runs', t => {
  const store = new GovernanceStore(':memory:')
  t.after(() => store.close())
  const sessionId = 'codex:activity-fixture'
  const start = Date.parse('2026-11-21T16:02:24Z')
  t.mock.timers.enable({apis:['Date'], now:start})
  const create = (id:string) => store.createMatrix({id,sessionId,title:id,repoIds:[],target:'research'})
  const input = (matrixId:string, promptSequence:number) => ({matrixId,revision:1,sessionId,promptSequence})
  create('alignment')
  const first = input('alignment', 42)
  store.recordActivity({...first,state:'working'})
  store.recordStage({...first,stage:'validating'})
  store.recordStage({...first,stage:'blocked',reason:'The check failed'})
  const wait = store.recordActivity({...first,state:'awaiting_user',question:'Repair the check?'})
  assert.equal(activityLabel(wait),'等你确认：Repair the check?')
  assert.equal(workPhase(wait),'validating')
  assert.equal(workflowIssue(wait),'验证待处理')

  store.endPreviousTurnActivity(sessionId, 47)
  create('details')
  const current = input('details', 47)
  store.recordActivity({...current,state:'working'})
  t.mock.timers.tick(300_000)
  const row = () => store.getMatrix('details')
  assert.equal(activityLabel(row()),'最近活动已过期，运行待核实')
  assert.equal(activityElapsed(row().activity!),'截至最近观测，不足 1 分钟')
  store.refreshTurnActivity(sessionId, 42, 'alignment')
  store.refreshTurnActivity('codex:other', 47, 'details')
  assert.equal(row().activity?.state,'unknown')
  store.refreshTurnActivity(sessionId, 47, 'details')
  assert.equal(activityLabel(row()),'正在工作')
  assert.equal(activityElapsed(row().activity!),'5 分钟')
  assert.deepEqual(store.getMatrix('alignment').activity,wait.activity)
  assert.equal(store.getMatrix('alignment').lastFailure?.reason,'The check failed')

  create('sibling')
  store.recordActivity({...input('sibling',47),state:'working'})
  assert.equal(row().activity?.state,'working')
  assert.equal(store.getMatrix('sibling').activity?.state,'working')
  t.mock.timers.tick(300_000)
  store.refreshTurnActivity(sessionId,47)
  assert.equal(row().activity?.state,'unknown')
  assert.equal(store.getMatrix('sibling').activity?.state,'unknown')
  store.refreshTurnActivity(sessionId,47,'sibling')
  assert.equal(row().activity?.state,'unknown')
  assert.equal(store.getMatrix('sibling').activity?.state,'working')
  store.recordActivity({...current,state:'working'})
  const paused = store.recordActivity({...input('sibling',47),state:'paused'})
  t.mock.timers.tick(1_000)
  store.refreshTurnActivity(sessionId,47)
  assert.equal(row().activity?.observedAt,new Date().toISOString())
  assert.deepEqual(store.getMatrix('sibling').activity,paused.activity)
  store.recordActivity({...input('sibling',47),state:'working'})
  store.endTurnActivity(sessionId,47)
  store.refreshTurnActivity(sessionId,47,'sibling')
  assert.equal(row().activity?.state,'idle')
  assert.equal(store.getMatrix('sibling').activity?.state,'idle')
  assert.deepEqual(store.getMatrix('alignment').activity,wait.activity)
})


test('local settings distinguish an installed configuration from observed host evidence', () => {
  const host: AgentHost = { id: 'codex', name: 'Codex', installed: true, configured: true, connected: false, status: 'awaiting_host' }
  assert.equal(hostStatusText(host), '已配置，待验证')
  assert.deepEqual(allowedActions(host), ['allow-always', 'disconnect'])
  assert.equal(hostStatusText({ ...host, connected: true, status: 'connected' }), '已验证连通')
  assert.deepEqual(allowedActions({ ...host, connected: true, status: 'connected' }), ['allow-always', 'disconnect'])
  assert.deepEqual(allowedActions({ ...host, configured: false, status: 'available' }), ['connect'])
  assert.deepEqual(allowedActions({ ...host, configured: false, status: 'partial' }), ['connect', 'disconnect'])
  for (const id of ['claude', 'deepseek'] as const) assert.deepEqual(allowedActions({ ...host, id }), ['disconnect'])
  assert.deepEqual(allowedActions({ ...host, status: 'conflict' }), [])
  assert.deepEqual(allowedActions({ ...host, configured: false, installed: false, status: 'not_installed' }), [])
  assert.throws(() => decodeConnections({ hosts: [host] }))
  assert.throws(() => decodeConnections({ csrfToken: 't', hosts: [host, host] }))
})

test('connection settings are only offered on a loopback hostname', () => {
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) assert.equal(isLoopbackHostname(hostname), true)
  for (const hostname of ['remote.local', 'localhost.example.org', '127.0.0.999', '0.0.0.0']) {
    assert.equal(isLoopbackHostname(hostname), false)
  }
})


test('workspace presents each revision once and preserves records sharing a title', () => {
  const seed: Matrix = {
    id: 'sample', title: '统计报表', goal: '按月份查看统计报表', repoIds: ['web'], revision: 1,
    createdAt: '2026-11-01', updatedAt: '2026-11-02', target: 'repo_accepted',
    stage: 'delivered', reason: null, dependencies: [], delivery: null, acceptedSources: { web: 'a' },
  }
  const repo = {
    id: 'web', name: '账单', observedHead: 'a', trustedHead: 'a',
    versionDiff: { artifactId: 'v1', missing: [{ matrixId: 'gap', title: seed.title, revision: 1 }] },
  }
  const rows = [
    {...seed, id: 'queued', stage: 'waiting', acceptedSources: {}},
    {...seed, id: 'gap'},
    {...seed, id: 'partial', stage: 'partial'},
    {...seed, id: 'cancelled', stage: 'cancelled', acceptedSources: {}},
    {...seed, id: 'release-intent', target: 'release', stage: 'developing', acceptedSources: {}},
    {...seed, id: 'publishing', target: 'release', stage: 'developing', acceptedSources: {}, releaseProgress: 'source_fixed' as const},
    {...seed, id: 'installing', target: 'release', stage: 'developing', acceptedSources: {}, releaseProgress: 'awaiting_installation' as const},
    {...seed, id: 'published', target: 'release', stage: 'delivered', acceptedSources: {}, releaseProgress: 'source_fixed' as const},
    ...Array.from({length: 7}, (_, i) => ({...seed, id: 'past-' + i, updatedAt: '2026-11-1' + i})),
  ]
  const sections = workspaceSections(repo, rows)
  const visibleIds = [...sections.development, ...sections.releases, ...sections.latest, ...sections.history].map(m => m.id)
  visibleIds.push(...sections.missing.map(m => m.matrixId))
  assert.deepEqual(visibleIds.sort(), rows.map(m => m.id).sort())
  assert.equal(sections.latest.some(m => m.id === 'partial'), true)
  assert.equal(sections.history.some(m => m.id === 'cancelled'), true)
  assert.equal(sections.development.some(m => m.id === 'queued'), true)
  assert.equal(sections.development.some(m => m.id === 'release-intent'), true)
  assert.equal(sections.history.some(m => m.id === 'published'), true)
  assert.deepEqual(sections.releases.map(m => [m.id, matrixStageName(m)]), [
    ['publishing', '来源已固定'], ['installing', '待安装核验'],
  ])
  const otherRevision = workspaceSections(repo, [{...seed, id: 'gap', revision: 2}])
  assert.equal(otherRevision.missing[0].revision, 1)
  assert.equal(otherRevision.latest[0].revision, 2)
})


test('an identified worktree and an offline projection retain their distinct uncertainties', () => {
  const repo = { id: 'observed-r', name: '网页', trustedHead: null, observedHead: 'a', versionDiff: null, baselineStatus: 'awaiting_identification' }
  const snapshot = decodeOverview({ repos: [repo], matrices: [], queue: [], artifacts: [], offline: true })
  assert.equal(snapshot.offline, true)
  assert.equal(baselineSummary(snapshot.repos[0], false), '基线待辨认')
  assert.match(baselineSummary({ ...repo, baselineStatus: undefined, trustedHead: 'b' }, true)!, /外部改动待核验/)
  assert.throws(() => decodeOverview({ repos: [], matrices: [], queue: [], offline: 'false' }))
})


test('colliding names use real context and preserve unresolved equal identities in a single choice', () => {
  const base: Matrix = {
    id: 'one', title: '账单搜索', goal: '账单搜索', revision: 1, target: 'repo_accepted', repoIds: ['web'],
    stage: 'delivered', createdAt: '2026-11-19T15:00:00Z', updatedAt: '2026-11-19T16:00:00Z',
    reason: null, acceptedSources: { web: 'a' }, delivery: null, dependencies: [],
  }
  const differentId = { ...base, id: 'two' }
  const same = matrixNames([base, differentId], [], 'web')
  assert.equal(same.get('two'), same.get('one'))
  assert.equal(same.get('one')?.label, '账单搜索 ×2')
  assert.deepEqual(same.get('one')?.members.map(m => m.id), ['one', 'two'])
  assert.equal(mixedVersionGroups(same, [{matrixId:'two',revision:1}]).get('one'), 1)
  assert.equal(mixedVersionGroups(same, [{matrixId:'two',revision:2}]).size, 0)
  assert.equal(mixedVersionGroups(same, [base,differentId].map(m => ({ matrixId:m.id, revision:m.revision }))).size, 0)
  const goals = matrixNames([{ ...base, goal: '按客户搜索' }, { ...differentId, goal: '按发票搜索' }], [], 'web')
  assert.equal(goals.get('one')?.label, '按客户搜索 · 账单搜索')
  assert.equal(goals.get('two')?.label, '按发票搜索 · 账单搜索')
  const times = matrixNames([base, { ...differentId, createdAt: '2026-11-19T15:00:05Z' }], [], 'web')
  assert.notEqual(times.get('one')?.label, times.get('two')?.label)
  assert.equal(matrixNames([base], [], 'web').get('one')?.label, base.title)
})

test('development rail uses the selected repository and distinguishes a live verifier from a queued task', () => {
  const store = new GovernanceStore(':memory:')
  try {
    const a = store.registerRepo({name:'Web', authority:'web'})
    const b = store.registerRepo({name:'API', authority:'api'})
    const sessionId = 'codex:rail'
    const m = store.createMatrix({id:'rail', title:'Progress', repoIds:[a.id,b.id], sessionId})
    const report = {matrixId:m.id, revision:1, sessionId, promptSequence:1, state:'working' as const}
    const view = () => decodeOverview(store.getOverview()).matrices[0]
    const progress = () => developmentProgress(view(), a.id)
    store.recordActivity({...report, phase:'ready_to_edit'})
    assert.equal(progress().position, .5)
    store.recordActivity({...report, phase:'developing'})
    assert.equal(progress().position, 1)
    store.reportSubmission(m.id, 1, a.id, 'source_fixed')
    assert.equal(progress().position, 1.5)
    assert.equal(developmentProgress(view(), b.id).position, 1)
    store.reportSubmission(m.id, 1, a.id, 'validating')
    assert.equal(progress().position, 2)
    const task = {...view(), verifyingRepoIds:[a.id]}
    const request = {id:'q', matrixId:m.id, repoId:a.id, sequence:1, state:'queued', reason:null, resources:[]}
    assert.deepEqual(developmentProgress(task, a.id, request), {
      position:2 + 1 / 3, label:'验证通过，排队待接收', tone:'waiting',
    })
    const claimed = {...request, state:'claimed'}
    const integrating = developmentProgress({...task, activity:null}, a.id, claimed)
    assert.equal(integrating.position, 2 + 2 / 3)
    assert.equal(integrating.tone, 'active')
    for (const inactive of [
      {...task, verifyingRepoIds:[]},
      {...task, activity:{state:'paused' as const, observedAt:m.createdAt}},
      {...task, stage:'blocked'},
    ]) assert.notEqual(developmentProgress(inactive, a.id, claimed).tone, 'active')
    assert.notEqual(developmentProgress(task,a.id,claimed,true).tone, 'active')
    assert.equal(developmentProgress({...task, stage:'partial'}, b.id).position, null)
    assert.equal(developmentProgress({...task, acceptedSources:{[a.id]:'source'}},a.id).position, 3)
    store.recordActivity({...report,phase:'developing'})
    assert.equal(progress().position, 1)
  } finally { store.close() }
})
