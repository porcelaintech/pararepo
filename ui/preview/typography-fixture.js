// Only the preview iframe loads this script. Its data lives for the lifetime of that frame.
(() => {
  const billing = 'billing-service'
  const consoleRepo = 'account-console'
  const clock = Date.parse('2026-11-28T02:40:00Z')
  const at = (hours = 0) => new Date(clock - hours * 3_600_000).toISOString()
  const oid = (seed, length = 40) => seed.repeat(Math.ceil(length / seed.length)).slice(0, length)
  const head = oid('8c34e29a')
  const previous = oid('3d0b61fe')
  const activity = state => ({state, observedAt: at()})

  function task(id, title, stage, extra = {}) {
    return {
      id, title, stage, goal: title, revision: 1, repoIds: [billing], target: 'repo_accepted',
      reason: null, createdAt: at(36), updatedAt: at(), dependencies: [], acceptedSources: {}, delivery: null,
      ...extra,
    }
  }

  const pastTitles = [
    '账单下载权限', '交易状态筛选', '邮件通知时间', '结算周期校验', '支付渠道标签',
    '导出明细排序', '调整退款对账规则', '批量同步发票状态', '账单详情返回位置', '月度汇总邮件',
    '补全收款账户信息', '导出任务进度', '修正跨月时间范围', '收据抬头校验', '记住上次筛选',
    '显示到账时间', '对账差异标记', '按币种查看合计', '调整金额格式', '发票状态说明',
    '纠正账单重复计数', '导入记录查询', '汇率生效日期', '交易备注换行', '批量下载收据',
    '到期提醒设置', '补录银行流水号', '恢复归档筛选条件', '展示结算明细', '交易状态更新提示',
    '账期名称校验', '订单号精确查询', '调整重复付款提示', '对账摘要导出', '录入退款原因',
  ]
  const past = pastTitles.map((title, index) => {
    const time = at(1 + index * 8)
    const source = index < 2 ? head : previous
    return task('billing-' + String(216 - index), title, 'delivered', {
      revision: index === 2 ? 2 : 1, createdAt: at(24 + index * 8), updatedAt: time,
      acceptedSources: {[billing]: source}, delivery: {evidenceId: oid('9af8b4c7',64), summary: title + '已通过仓库验证。'},
    })
  })
  const search = task('billing-search', '账单搜索', 'developing', {
    goal: '按月份和收款方查询账单，保留上次使用的筛选条件。',
    revision: 2, executor: 'codex', activity: activity('working'),
    dependencies: [{producerId: past[1].id, revision: 1, outputKey: '交易状态字段', qualification: 'fixed_file'}],
  })
  const verification = task('billing-refund-export', '退款明细导出', 'validating', {
    goal: '导出所选账期的逐笔退款明细，并校验币种和金额。', executor: 'claude',
    verifyingRepoIds: [billing], activity: activity('working'),
  })
  const waiting = task('billing-date-filter', '跨月日期筛选', 'waiting', {
    goal: '账期跨月时按实际起止日期筛选交易。', executor: 'codex', activity: activity('idle'),
  })
  const confirm = task('billing-mail-rule', '逾期邮件提醒', 'planned', {
    goal: '给未结清账单发送到期提醒。', executor: 'claude',
    activity: {...activity('awaiting_user'), question: '提醒默认提前一天还是三天发送？'},
  })
  const release = task('billing-release-242', '发布 v2.4.2', 'accepted', {
    goal: '生成包含最新权限调整的可安装版本。', target: 'release', releaseProgress: 'source_fixed',
    acceptedSources: {[billing]: head}, activity: activity('working'), executor: 'codex',
  })
  const consoleTask = task('console-login', '登录记录筛选', 'developing', {
    repoIds: [consoleRepo], executor: 'codex', activity: activity('working'),
  })
  const matrices = [search, verification, waiting, confirm, release, consoleTask, ...past]
  const record = t => ({matrixId: t.id, revision: t.revision, title: t.title})
  const projects = [{id: 'finance', name: '结算平台', repoIds: [billing, consoleRepo]}]
  const makeRepo = (id, name, source) => ({
    id, name, trustedHead: source, observedHead: source, trustedHeadCommittedAt: at(1), versionDiff: null,
  })
  const repos = [
    {...makeRepo(billing, '账单服务', head), versionDiff: {artifactId: 'v241', missing: past.slice(0,2).map(record)}},
    makeRepo(consoleRepo, '管理控制台', previous), makeRepo('component-docs', '组件文档', null),
  ]
  const queue = [{
    id: 'billing-request-37', matrixId: waiting.id, revision: 1, repoId: billing, sequence: 37,
    state: 'queued', reason: null, eligiblePosition: 1, resources: ['repo:' + billing],
  }]
  function archive(id, label, hours, source, received, excluded, inUse = false) {
    return {
      id, repoId: billing, label, source, createdAt: at(hours), inUse,
      installation: {
        received, excluded, observedAt: at(hours), evidenceId: oid('83a2df16',64),
        dmgSha256: oid(id === 'v241' ? '4f735ad1' : '78303ef2',64), manifestSha256: oid('a4e12b7f',64),
      },
    }
  }
  const artifacts = [
    archive('v241', 'v2.4.1', 15, previous, past.slice(2).map(record), [search, verification].map(record), true),
    archive('v240', 'v2.4.0', 40, oid('b0e710d2'), [{...record(past[2]), revision: 1}, ...past.slice(5).map(record)], []),
    {id: 'v239', repoId: billing, label: 'v2.3.9', source: oid('75ed023a'), createdAt: at(72), inUse: false},
  ]
  const overview = {repos, projects, matrices, queue, artifacts}
  const hosts = [
    {id: 'codex', name: 'Codex', installed: true, configured: true, connected: true, status: 'connected'},
    {id: 'claude', name: 'Claude Code', installed: true, configured: false, connected: false, status: 'available'},
    {id: 'deepseek', name: 'DeepSeek Harness', installed: true, configured: true, connected: false, status: 'partial'},
  ]
  const csrfToken = 'fixture-only'

  function lineage(repoId) {
    const repo = repos.find(r => r.id === repoId)
    if (!repo) return null
    const view = {repoId, trustedHead: repo.trustedHead, observedAt: at(), nextBefore: null, active: [], batches: []}
    if (repoId === billing) {
      const origin = {kind: 'commit', oid: previous}
      view.batches.push({
        seq: 2, at: at(1), kind: 'batch', head, previous, members: past.slice(0,2).map((t,i) => ({
          ...record(t), origin, requestId: 'request-' + t.id, candidateOid: oid(i ? '9a941bc7' : 'e52d638f'),
          integrationEvidenceId: oid('e17f690b',64),
        })),
      })
      view.active.push({...record(waiting), origin: {kind: 'commit',oid: head}, request: {candidateOid: oid('397e8e14')}})
    }
    if (repo.trustedHead) view.batches.push({
      seq: 1, at: at(50), kind: 'initial', head: repoId === billing ? previous : repo.trustedHead,
      previous: null, members: [],
    })
    return view
  }

  const json = (value, status = 200) => Response.json(value, {status})
  const error = (message, status) => json({error: {message}}, status)
  let nextId = 1
  function catalog(action, body) {
    if (action === 'rename-repo') {
      const repo = repos.find(r => r.id === body.repoId)
      if (!repo || !body.name?.trim()) return error('请填写仓库名称。', 400)
      repo.name = body.name.trim()
    } else if (action === 'create') {
      if (!body.name?.trim()) return error('请填写 Project 名称。', 400)
      projects.push({id: 'project-' + nextId++, name: body.name.trim(), repoIds: body.repoIds ?? []})
    } else if (action === 'add') {
      const project = projects.find(p => p.id === body.projectId)
      if (!project) return error('请先选择 Project。', 400)
      project.repoIds = [...new Set([...project.repoIds, ...(body.repoIds ?? [])])]
    } else if (action === 'choose-folder' || action === 'choose-files') {
      return error('此预览使用示例仓库，系统文件选择器仅在应用中提供。', 400)
    } else {
      return error('此操作仅在应用中提供。', 404)
    }
    return json({result: {}})
  }

  window.fetch = async (input, options = {}) => {
    const request = input instanceof Request ? input : null
    const signal = options.signal ?? request?.signal
    signal?.throwIfAborted()
    const url = new URL(request?.url ?? input, 'https://preview.invalid/')
    const method = (options.method ?? request?.method ?? 'GET').toUpperCase()
    if (url.origin !== 'https://preview.invalid' && url.origin !== window.location.origin) return error('预览仅使用本地示例数据。', 403)
    if (method === 'HEAD' && url.pathname === '/settings') return new Response(null)
    if (method === 'GET') {
      if (url.pathname === '/api/overview') return json(overview)
      if (url.pathname === '/api/local/catalog') return json({projects, csrfToken})
      if (url.pathname === '/api/local/agents') return json({hosts, csrfToken})
      const route = /^\/api\/repositories\/([^/]+)\/lineage$/.exec(url.pathname)
      if (route) {
        const view = lineage(decodeURIComponent(route[1]))
        if (view) return json(view)
      }
    }
    if (method === 'POST') {
      const route = /^\/api\/local\/agents\/(codex|claude|deepseek)\/(connect|disconnect)$/.exec(url.pathname)
      if (route) {
        const host = hosts.find(item => item.id === route[1])
        const connected = route[2] === 'connect'
        Object.assign(host, {connected, configured: connected, status: connected ? 'connected' : 'available'})
        return json({result: {}})
      }
      const action = /^\/api\/local\/catalog\/([a-z-]+)$/.exec(url.pathname)
      if (action) return catalog(action[1], JSON.parse(options.body ?? (request && await request.text()) ?? '{}'))
    }
    return error('此操作仅在应用中提供。', 404)
  }

  // Start with the populated board through the same tree control used by a visitor.
  if (window.__PARAREPO_PREVIEW_PAGE__ !== '/settings') {
    const selectInitialRepo = new MutationObserver(() => {
      const item = document.querySelector('[role="treeitem"] [title="账单服务"]')?.closest('[role="treeitem"]')
      if (item) {
        selectInitialRepo.disconnect()
        item.click()
      } else if (document.querySelector('.agents-page')) {
        selectInitialRepo.disconnect()
      }
    })
    selectInitialRepo.observe(document.documentElement, {subtree: true, childList: true})
  }
})()
