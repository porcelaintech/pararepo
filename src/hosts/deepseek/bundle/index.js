import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

export const inject = ['tools', 'workingDirectory', 'systemPrompt']

// Names and argument shapes from the native DeepSeek Harness 0.2.2 tool schemas.
export function normalizeTool(name, input = {}) {
  switch (name) {
    case 'write': return { tool_name: 'Write', tool_input: { file_path: input.file_path } }
    case 'edit': return { tool_name: 'Edit', tool_input: { file_path: input.file_path } }
    case 'apply_patch': return { tool_name: 'apply_patch', tool_input: { command: input.input } }
    case 'str_replace_editor': {
      if (input.command === 'view') return { tool_name: 'Read', tool_input: {} }
      return { tool_name: 'Edit', tool_input: { file_path: input.path } }
    }
    case 'read':
    case 'read_image':
    case 'terminal_read':
    case 'terminal_list':
      return { tool_name: 'Read', tool_input: {} }
    case 'bash':
    case 'pwsh':
    case 'terminal_send':
    case 'terminal_open':
      return { tool_name: 'Bash', tool_input: { command: input.command ?? input.text } }
    default:
      return { tool_name: name, tool_input: input }
  }
}

function localPolicy() {
  const directory = dirname(fileURLToPath(import.meta.url))
  const { nodePath, cliPath, pararepoHome } = JSON.parse(readFileSync(new URL('./runtime.json', import.meta.url), 'utf8'))
  if (!isAbsolute(nodePath) || !isAbsolute(cliPath)) throw new Error('Pararepo requires its installed absolute runtime and CLI paths')
  return (event, signal) => new Promise((resolve, reject) => {
    const child = execFile(nodePath, [cliPath, 'hook', 'deepseek'], { cwd: directory, env: { ...process.env, ...(pararepoHome ? { PARAREPO_HOME: pararepoHome } : {}) }, signal, timeout: 8000, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error('Pararepo could not verify this operation with its installed runtime'))
      try {
        const result = stdout.trim() ? JSON.parse(stdout) : {}
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid bridge decision')
        resolve(result)
      } catch (error) { reject(error) }
    })
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify(event))
  })
}

export function apply(ctx) {
  attach(ctx, localPolicy())
}

// The exported binding also exercises the native event contract with a test policy.
export function attach(ctx, decide) {
  const hints = new WeakMap()
  const pending = new WeakMap()
  const sessions = new WeakMap()
  const turnPrompts = new WeakMap()
  function envelope(event, agent, extras = {}) {
    return {
      hook_event_name: event,
      session_id: agent.session.id,
      cwd: ctx.workingDirectory.get(agent.session),
      ...extras,
    }
  }
  async function refresh(agent, result, signal) {
    if (!result.pararepo_worktree || result.pararepo_worktree === ctx.workingDirectory.get(agent.session)) return
    if (!isAbsolute(result.pararepo_worktree)) throw new Error('Pararepo returned an invalid workspace path')
    await ctx.workingDirectory.set(agent, result.pararepo_worktree, signal)
  }
  async function sessionFact(agent, eventName, extra, signal) {
    const result = await decide(envelope(eventName, agent, extra), signal)
    const hint = result.hookSpecificOutput?.additionalContext
    if (hint) hints.set(agent, hint)
    return result
  }
  ctx.on('agent/created', async ({ agent, source, signal }) => {
    sessions.set(agent.session, agent)
    try { await sessionFact(agent, 'SessionStart', { source }, signal) }
    catch (error) {
      if (!signal?.aborted) ctx.logger.warn('Pararepo session observation is unavailable: ' + error.message)
    }
  })
  // The native SDK/desktop followup pipeline assigns source.kind=user and a stable message ID.
  // Injected system notices and our own receipt reminders also have role=user but a different source.
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.role !== 'user' || message.source?.kind !== 'user' || !message.id) return
    const previous = pending.get(agent)
    const ready = Promise.resolve(previous).then(() => sessionFact(agent, 'UserPromptSubmit', { turn_id: message.id }))
      .catch(() => ctx.logger.warn('Pararepo could not refresh this session; the next governed operation will recheck the binding.'))
    pending.set(agent, ready)
  })
  // Observe the committed end event. A turn-stopping callback can be followed
  // by steering, so it is not evidence that execution actually ended.
  ctx.on('agent/turn-stopping', async ({agent, signal}) => {
    const turnId = turnPrompts.get(agent.session)
    if (signal?.aborted || !turnId) return
    await pending.get(agent)
    const response = await decide(envelope('Stop', agent, {turn_id:turnId, pararepo_probe:true}), signal)
      .catch(() => { ctx.logger?.warn('Pararepo could not check for workflow follow-up.') })
    if (response?.decision === 'block' && response.reason && !signal?.aborted)
      agent.steer({id:randomUUID(), role:'user', content:[{type:'text', text:response.reason}], source:{kind:'pararepo-continuation'}})
  })
  ctx.on('session/event', (session, event) => {
    const agent = sessions.get(session)
    if (!agent) return
    if (event.type === 'user/message' && event.data.source?.kind === 'user' && event.data.id)
      turnPrompts.set(session, event.data.id)
    if (event.type !== 'turn/end') return
    const prompt = turnPrompts.get(session)
    turnPrompts.delete(session)
    if (!prompt) return
    void Promise.resolve(pending.get(agent)).then(() => decide(envelope('Stop', agent, {
      turn_id: prompt, pararepo_observed_end: true, interrupted: ['aborted', 'interrupted'].includes(event.data.reason.kind),
    }))).catch(() => ctx.logger?.warn('Pararepo could not observe this turn ending.'))
  })
  // Model-only guidance uses the native system prompt. Session credentials do not become chat messages.
  ctx.systemPrompt.section({ name: 'pararepo:workspace', order: 1850, interpolate: false, text: context => hints.get(context.agent) ?? '' })
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    await pending.get(context.agent)
    const result = await next()
    const section = result.sections.find(item => item.name === 'pararepo:workspace')
    if (section && context.agent) section.text = hints.get(context.agent) ?? ''
    return result
  })
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!exec.agent || !exec.name.startsWith('mcp__pararepo__')) return next()
    try {
      await pending.get(exec.agent)
      const decision = await decide(envelope('PreToolUse', exec.agent, normalizeTool(exec.name, exec.arguments)), exec.signal)
      const out = decision.hookSpecificOutput
      if (out?.permissionDecision === 'deny') return {kind:'deny', reason:out.permissionDecisionReason}
    } catch {
      return {kind:'deny', reason:'Pararepo could not authenticate its own operation.'}
    }
    return next()
  }, {prepend:true})
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const begin = exec.name === 'mcp__pararepo__pararepo_begin'
    if (!exec.agent || (!begin && exec.name !== 'mcp__pararepo__pararepo_context')) return next()
    const outcome = await next()
    if (result.isError || exec.signal?.aborted || outcome?.kind !== 'accept') return outcome
    let args = exec.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { return outcome }
    }
    const matrix = begin ? args?.id : args?.matrixId
    if (typeof matrix !== 'string' || !matrix) return outcome
    try {
      const binding = await sessionFact(exec.agent, 'SessionStart', {source:'resume'}, exec.signal)
      if (binding.pararepo_matrix === matrix) await refresh(exec.agent, binding, exec.signal)
    } catch { ctx.logger?.warn('Pararepo workspace binding is pending.') }
    return outcome
  })
  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent || result.isError || exec.signal?.aborted || exec.name.startsWith('mcp__pararepo__')) return
    const turnId = turnPrompts.get(exec.agent.session)
    const observed = normalizeTool(exec.name, exec.arguments)
    const editor = ['Write', 'Edit', 'apply_patch'].includes(observed.tool_name)
    if (!turnId && !editor) return
    void decide(envelope('PostToolUse', exec.agent, {
      tool_name:observed.tool_name, ...(editor && {tool_input:observed.tool_input}),
      ...(turnId ? {turn_id:turnId} : {}),
    }), exec.signal).catch(() => ctx.logger?.warn('Pararepo could not refresh its local observation.'))
  })
}
