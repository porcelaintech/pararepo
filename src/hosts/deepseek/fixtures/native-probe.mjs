// Runs on a real SDK agent in an isolated profile. Direct native tool invocation avoids a paid model call.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export const inject = ['agents', 'tools', 'workingDirectory', 'systemPrompt']

async function sessionCredential(ctx, agent, signal) {
  for (let i = 0; i < 25; i++) {
    const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, signal })
    const text = assembly.sections.find(section => section.name === 'pararepo:workspace')?.text ?? ''
    const token = text.match(/pr_s_[A-Za-z0-9_-]{43}/)?.[0]
    if (token) return token
    await wait(100)
  }
  throw new Error('No session attestation in the native model prompt')
}

export function apply(ctx, config) {
  const timer = setTimeout(async () => {
    let handle
    const report = {}
    const signal = AbortSignal.timeout(30_000)
    try {
      handle = await ctx.agents.create({ sessionId: 'pararepo-native-fixture', agentOptions: { provider: 'deepseek', model: 'deepseek-v4-flash' } })
      const agent = handle.agent
      report.before = ctx.workingDirectory.get(agent.session)
      agent.inject({ id: randomUUID(), role: 'user', source: { kind: 'pararepo-test-notice' }, content: [{type: 'text', text: 'Internal test notice.'}] })
      const messageId = randomUUID()
      agent.inject({ id: messageId, role: 'user', source: { kind: 'user' }, content: [{type:'text', text:'Add a result marker. Keep my existing changes.'}] })
      report.userInputId = messageId
      const sessionToken = await sessionCredential(ctx, agent, signal)
      async function call(name, args) {
        const batch = await ctx.tools.execute({ agent, calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }], signal })
        return batch.results[0].result
      }
      async function mcp(name, args) {
        const result = await call('mcp__pararepo__pararepo_' + name, { ...args, sessionToken, sessionId: agent.session.id, host: 'deepseek' })
        if (result.isError) throw new Error(name + ': ' + JSON.stringify(result.error ?? result.content))
        const content = result.content?.find(item => item.type === 'text')
        return content ? JSON.parse(content.text) : result.value
      }

      const matrixId = 'deepseek-native-check'
      const start = await mcp('begin', { id: matrixId, title: 'Add a result marker', goal: 'File reads accepted',
        contract: { scope: 'Result marker file', acceptance: 'The file reads accepted' }, repoPaths: [config.original] })
      const repoId = start.matrix.repoIds[0]
      const patch = path => '*** Begin Patch\n*** Add File: ' + path + '\n+accepted\n*** End Patch'
      const expected = start.workspaces.find(w => w.repoId === repoId)?.path
      if (!expected) throw new Error('begin returned no task worktree for this repository')
      // First post-begin action is a real relative edit, with no preparatory context call or manual cd.
      const allowed = await call('apply_patch', { input: patch('result.txt') })
      report.after = ctx.workingDirectory.get(agent.session)
      report.expectedWorktree = expected
      report.firstEditInBoundTree = existsSync(join(expected,'result.txt'))
      report.firstEditInOriginal = existsSync(join(config.original,'result.txt'))
      if (allowed.isError || report.after !== expected || !report.firstEditInBoundTree || report.firstEditInOriginal) {
        throw new Error('First post-begin edit did not bind correctly: cwdMatches=' + (report.after === expected)
          + ', inTask=' + report.firstEditInBoundTree + ', inOriginal=' + report.firstEditInOriginal
          + ', editError=' + !!allowed.isError)
      }
      report.changed = readFileSync(join(expected,'result.txt'),'utf8') === 'accepted\n'
      report.originalPreserved = !report.firstEditInOriginal && !existsSync(join(config.original,'unexpected.txt'))
      const read = await call('read', { file_path: join(config.original,'unfinished') })
      report.nativeRead = !read.isError
      report.redacted = !JSON.stringify(read).includes(sessionToken)
      const context = await mcp('context', { matrixId })
      report.contextMatched = JSON.stringify(context).includes(report.after)
      const artifactLabel = 'Verified result marker'
      const verification = await mcp('add_check', {
        matrixId, repoId, checks: [{
          id: 'verified-marker',
          label: 'The integrated marker contains the requested text',
          stages: ['integration'],
          program: [
            "import {readFileSync,writeFileSync} from 'node:fs'",
            "import {join} from 'node:path'",
            "const marker=readFileSync('result.txt')",
            "if (!marker.equals(Buffer.from('accepted\\n'))) throw new Error('Unexpected marker contents')",
            "writeFileSync(join(process.env.PARAREPO_OUTPUT_DIR,'marker.txt'), marker)",
          ].join('\n'),
          output: { path: 'marker.txt', type: 'file', label: artifactLabel },
        }],
      })
      report.checkBound = verification.matrixId === matrixId && verification.repoId === repoId && !!verification.profileDigest
      await mcp('submit', { matrixId, repoId, paths: ['result.txt'], message: 'Add verified result marker' })
      await mcp('receive', { repoId, key: 'deepseek-native-accept' })
      const result = await mcp('finish', { matrixId })
      const output = result.delivery.outputs.find(item => item.label === artifactLabel)
      report.delivered = typeof result.reply === 'string' && !!output && result.reply.includes(output.reference) &&
        readFileSync(output.reference, 'utf8') === 'accepted\n'
    } catch (error) {
      report.error = String(error.message).replace(/pr_s_[A-Za-z0-9_-]{43}/g, '[redacted]').slice(0, 650)
    } finally {
      writeFileSync(config.report, JSON.stringify(report))
      await handle?.dispose()
    }
  }, 1500)
  ctx.effect(() => () => clearTimeout(timer))
}
