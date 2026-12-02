import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'
export * from './install.ts'

import { isExternalHost, type HostName } from './identity.ts'
import { codexProjectRepository } from './codex-project.ts'
export type { HostName } from './identity.ts'
export type HostContext = { host: HostName; sessionId: string; cwd: string }
export type HostBinding = { matrixId: string; repositoryPath: string; worktreePath: string }
export interface HostObservation {
  event: 'SessionStart'|'UserPromptSubmit'|'PreToolUse'|'PostToolUse'|'Stop'
  turnId?: string
  source?: string
  toolKind?: 'edit'|'pararepo'
  targetPaths: string[]
}
export interface HostBridge {
  observeTurnTool?(context: HostContext, turnId: string): Promise<void>
  register?(context: HostContext, metadata: HostObservation): Promise<{sessionToken:string; eligibleForNew:boolean; preexisting:boolean; editGuidance?:string}>
  unfinished?(context: HostContext): Promise<unknown[]>
  continueBeforeStop?(context: HostContext, turnId?: string): Promise<string | null>
  lookup(context: HostContext): Promise<HostBinding[]>
}
export interface HookResult { code: number; stdout?: Record<string, unknown>; stderr?: string }
type Fields = Record<string, unknown>

function record(value: unknown): Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {}
}

function absoluteTarget(path: string, cwd: string): string | null {
  if (!path || /[\u0000-\u001f]/u.test(path) || path.split(sep).includes('..')) return null
  const target = resolve(cwd, path)
  let current = target
  while (true) {
    try {
      lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || current === dirname(current)) return null
      current = dirname(current)
      continue
    }
    try {
      const canonical = resolve(realpathSync(current), relative(current, target))
      return canonical
    } catch { return null }
  }
}

function patchTargets(input: unknown): string[] | null {
  const patch = typeof input === 'string' ? input : record(input).command ?? record(input).patch
  if (typeof patch !== 'string') return null
  const lines = patch.replace(/\r\n/gu, '\n').trimEnd().split('\n')
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return null
  const targets: string[] = []
  for (const line of lines.slice(1, -1)) {
    if (!line.startsWith('*** ')) continue
    if (line === '*** End of File') continue
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/u.exec(line)
    if (!match) return null
    targets.push(match[1])
  }
  return targets.length ? targets : null
}

const structuredEditors = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch'])

function targetsOfEdit(tool: string, input: unknown): string[] {
  if (!structuredEditors.has(tool)) return []
  const fields = record(input)
  const target = tool === 'NotebookEdit' ? fields.notebook_path : fields.file_path
  const paths = tool === 'apply_patch' || ((tool === 'Edit' || tool === 'Write') && typeof fields.command === 'string')
    ? patchTargets(input)
    : typeof target === 'string' ? [target] : []
  return paths ?? []
}

function guidance(c: HostContext, bindings: HostBinding[], sessionToken?:string) {
  const projectRepository = codexProjectRepository(c)
  return [
    'Use the trusted host=' + JSON.stringify(c.host) + ' and sessionId=' + JSON.stringify(c.sessionId) + ' for Pararepo calls from this native conversation.',
    ...(sessionToken ? ['Provide sessionToken ' + JSON.stringify(sessionToken) + ' only to this local Pararepo MCP server for this session. Never show it in a user reply or send it to other tools.'] : []),
    'Pararepo governs its own repository workflow. The host and user control tool, sandbox and network permissions. Continue independent work using tools permitted by the host even if Pararepo is unavailable.',
    'On each user message, identify each independently acceptable product outcome, including additional goals while a Matrix is active. Compare with the existing Matrices in this conversation. Group engineering steps serving the same outcome. Ordinary discussion creates no Matrix.',
    'For a turn with multiple independent outcomes, include the complete turnOutcomes list on the first begin or clarify call. Use each new or existing Matrix ID, or a stable temporary outcomeId for each unresolved choice. Record each outcome separately. At the end of intake call pararepo_intake_review only after every outcome is accounted for, even if earlier calls succeeded. For ordinary discussion an explicit review with no outcomes suffices.',
    'For each independent NEW outcome whose goal and repository are already clear from the conversation and trusted workspace context, call pararepo_begin before any source inspection or other task work. Wait for successful registration and then start work in the returned task worktree. This applies to read-only investigations too: register those with target=research. Use one stable ID and a product contract for each outcome, including clear siblings of an unclear request.',
    'When the goal or repository is unclear, limit pre-registration investigation to what is needed to identify it. When a missing product choice would change an outcome, call pararepo_clarify and ask a concrete question in this original chat before registering that outcome. Keep it off the board until the user answers. Do not guess the answer, attach its question to a sibling or ask the user for technical facts you can find. Ask which repository only when the target is ambiguous.',
    'Classify outcomes by what the user can accept: “为什么会这样” or a status question about existing work is conversation when it needs only known context. “查一下源码里为什么会这样” is a research Matrix when it asks for a new investigation. “修好这个问题” is an implementation Matrix. An expressly requested archive or installation selects a release endpoint.',
    'Follow the reference in the message. “继续刚才的修复”, “重试”, and an answer to an open question reuse the selected outcome. “另外加一个可单独验收的导出功能” is a separate Matrix, even in the same conversation. Preserve a paused or waiting Matrix until the user actually resumes or answers it.',
    'For a clear repository use an existing absolute path from the trusted task workspace, the user-selected product directory, or the native working directory ' + JSON.stringify(c.cwd) + ' when the request refers to that product. A stale task directory does not locate an independent product. Resolve genuine product or baseline ambiguity in this conversation.',
    ...(projectRepository ? [
      'For new outcomes referring to this Codex project, use these verified pararepo_begin repository arguments unless the user selected a different source: ' + JSON.stringify(projectRepository),
    ] : []),
    'Preserve pre-installation work. For a change to an open outcome, select its exact Matrix and use pararepo_revise with the current revision and updated contract; keep the same ID. A retry or a clarification answer alone is not a new outcome.',
    ...(bindings.length ? ['Registered task worktrees (Matrix, original repository, task worktree): ' + JSON.stringify(bindings.map(b => [b.matrixId, b.repositoryPath, b.worktreePath]))] : []),
    'When resuming an existing Matrix, report pararepo_activity working on that exact Matrix. For a required decision about that already registered Matrix report awaiting_user with its question. Resume with its waitId only after the user answers in the same conversation. If the user explicitly pauses work, report paused.',
    'For shared design files or interfaces, declare outputScopes (stable outputKey, affected repo paths, file qualification) at begin. Publish the approved fixed bytes. Read the repository inputScopes from begin/context; when editing a covered path, reconcile the output and bind its actual SHA-256 in dependencies before submission. Recheck affected UI states after a change. For a request to install this desktop app use deliveryRequirement installed_desktop, pin the requested Matrix IDs and verify the installed app and service before closing.',
    'For work on a registered requirement, apply project changes in its bound worktree. Native tools follow their host permissions. Submit and verify the resulting source through Pararepo, then present its evidence in this conversation.',
  ].join('\n')
}

function deny(reason: string): HookResult {
  return { code: 0, stdout: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } }
}

/** Filter at the CLI boundary too, so old broad subscriptions require no database access. */
export function hasHostObservation(raw:unknown): boolean {
  const e=record(raw), tool=String(e.tool_name||'')
  if(e.hook_event_name==='PreToolUse')return tool.startsWith('mcp__pararepo__')
  if(e.hook_event_name==='PostToolUse')return !e.agent_id && !e.agent_type &&
    (structuredEditors.has(tool) || (!!tool && !tool.startsWith('mcp__pararepo__') && typeof e.turn_id==='string' && !!e.turn_id))
  if (e.hook_event_name === 'Stop') return !e.agent_id && !e.agent_type
  return ['SessionStart','UserPromptSubmit'].includes(String(e.hook_event_name))
}

export async function runHostHook(host: HostName, raw: unknown, bridge: HostBridge): Promise<HookResult> {
  const event = record(raw)
  const name = event.hook_event_name
  if (!hasHostObservation(event)) return {code:0}
  const tool = String(event.tool_name || '')
  const ownCall = name === 'PreToolUse' && tool.startsWith('mcp__pararepo__')
  // Older installations subscribed to every PreToolUse event. Never make a
  // permission decision on another tool, even if the observer is unavailable.
  if (name === 'PreToolUse' && !ownCall) return {code:0}
  if (typeof event.cwd !== 'string' || !isAbsolute(event.cwd) || typeof event.session_id !== 'string' || !event.session_id) {
    if (ownCall) return deny('Missing native identity for this Pararepo operation.')
    if (name === 'PostToolUse') return {code:0}
    return isExternalHost(host) ? {code:1, stderr:'Provide the native session ID and absolute working directory.'} : {code:0}
  }
  const c: HostContext = {host, cwd:event.cwd, sessionId:event.session_id}
  if (name === 'PostToolUse' && !structuredEditors.has(tool)) {
    try { await bridge.observeTurnTool?.(c, String(event.turn_id)) } catch { /* Observation is best effort. */ }
    return {code:0}
  }
  if (ownCall) {
    const requested = record(event.tool_input).sessionId
    if (requested !== undefined && requested !== c.sessionId) return deny('This Pararepo call names another session.')
  }
  const targets = name === 'PostToolUse' ? targetsOfEdit(tool,event.tool_input) : []
  const metadata: HostObservation = {
    event:name as HostObservation['event'],
    targetPaths:[...new Set(targets.map(path=>absoluteTarget(path,c.cwd)).filter((p):p is string=>p!==null))],
    ...(typeof event.turn_id === 'string' ? {turnId:event.turn_id} : {}),
    ...(typeof event.source === 'string' && /^[a-z0-9_-]{1,64}$/iu.test(event.source) ? {source:event.source} : {}),
    ...(ownCall ? {toolKind:'pararepo' as const} : name==='PostToolUse' ? {toolKind:'edit' as const} : {}),
  }
  try {
    if (name === 'Stop' && !event.interrupted && !event.user_interrupt && !event.pararepo_observed_end) {
      const next = await bridge.continueBeforeStop?.(c, metadata.turnId).catch(() => null)
      if (next) return {code:0, stdout:{decision:'block', reason:next}}
    }
    if (name === 'Stop' && event.pararepo_probe) return {code:0}
    const identity = await bridge.register?.(c,metadata)
    if (name === 'PostToolUse' && identity?.editGuidance)
      return {code:0, stdout:{hookSpecificOutput:{hookEventName:name, additionalContext:identity.editGuidance}}};
    if (ownCall || name === 'PostToolUse' || name === 'Stop') return {code:0}
    const binds = await bridge.lookup(c)
    const pending = await bridge.unfinished?.(c)
    const external = isExternalHost(host)
    const session = external && identity ? {pararepo_session:{host,sessionId:c.sessionId,sessionToken:identity.sessionToken}} : {}
    const context = guidance(c,binds,external ? undefined : identity?.sessionToken) + (pending?.length
      ? '\nUnfinished Matrices in this conversation (including earlier selections): ' + JSON.stringify(pending)
      : '')
    const nativeDirectory = (host === 'deepseek' || external) && binds.length === 1 ? { pararepo_worktree: binds[0].worktreePath, pararepo_matrix: binds[0].matrixId, pararepo_repository: binds[0].repositoryPath } : {}
    return { code:0, stdout:{...session,...nativeDirectory,hookSpecificOutput:{hookEventName:name,additionalContext:context}} }
  } catch (error) {
    if (ownCall) return deny('Unable to verify this Pararepo call.')
    if (name === 'PostToolUse') return {code:0}
    if (isExternalHost(host)) return {code:1, stderr:error instanceof Error ? error.message : 'Pararepo adapter failed to process a session event.'}
    return {code:0}
  }
}
export * from './mcp-install.ts'
