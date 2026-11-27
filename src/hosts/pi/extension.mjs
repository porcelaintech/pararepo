import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

const prefix = 'mcp__pararepo__pararepo_';
const editors = {write:'Write', edit:'Edit'};

function invoke(command, args, env, input) {
  const result = spawnSync(command, args, {
    env: {...process.env, ...env},
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 12_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error(result.stderr?.trim() || result.error?.message || 'Pararepo local adapter stopped.');
  return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}

export default function pararepoPi(pi) {
  const launcher = process.env.PARAREPO_BIN;
  if (!launcher || !isAbsolute(launcher))
    throw new Error('Set PARAREPO_BIN to the absolute path to the Pararepo launcher.');
  let config;
  let turn;
  let reportedError;
  function report(ctx, error) {
    const message = error instanceof Error ? error.message : 'Pararepo adapter could not process the event.';
    if (message === reportedError) return;
    reportedError = message;
    if (ctx.hasUI) ctx.ui.notify(message, 'warning');
    else process.stderr.write('Pararepo: ' + message + '\n');
  }

  function observe(name, ctx, fields = {}) {
    if (!config) return {};
    try {
      const {command,args,env} = config.events;
      const result = invoke(command,args,env,{
        ...fields, hook_event_name:name, session_id:ctx.sessionManager.getSessionId(),
        cwd:ctx.cwd, turn_id:turn,
      });
      reportedError = undefined;
      return result;
    } catch (error) {
      report(ctx, error);
      return {};
    }
  }

  pi.on('session_start', (event, ctx) => {
    try {
      config = invoke(launcher, ['adapter','pi'], {});
      if (typeof pi.registerMcpServer !== 'function') throw new Error('Update Pi to a version with native MCP extension registration.');
      const {pararepo_session:identity} = observe('SessionStart', ctx, {source:event.reason === 'resume' ? 'resume' : 'startup'});
      if (!identity) throw new Error('Pi could not verify its local Pararepo session.');
      pi.registerMcpServer('pararepo', {...config.mcp, exposure:'direct', env:{
        ...config.mcp.env, PARAREPO_ADAPTER_HOST:identity.host,
        PARAREPO_ADAPTER_SESSION_ID:identity.sessionId, PARAREPO_ADAPTER_SESSION_TOKEN:identity.sessionToken,
      }});
    } catch (error) {
      config = undefined;
      report(ctx, error);
    }
  });

  pi.on('before_agent_start', (event, ctx) => {
    if (event.messageType === 'custom') return;
    turn = randomUUID();
    const result = observe('UserPromptSubmit', ctx);
    const context = result.hookSpecificOutput?.additionalContext;
    if (context) return {systemPrompt: event.systemPrompt + '\n\n' + context};
  });

  pi.on('tool_result', (event, ctx) => {
    if (event.isError || !turn || event.parentToolCallId || event.toolName.startsWith(prefix)) return;
    const editor = Object.hasOwn(editors,event.toolName) ? editors[event.toolName] : undefined;
    observe('PostToolUse', ctx, {
      tool_name:editor ?? event.toolName,
      ...(editor && {tool_input:{file_path:event.input?.path}}),
    });
  });

  pi.on('agent_before_settle', (event, ctx) => {
    if (!turn) return;
    const result = observe('Stop',ctx);
    if (result.decision === 'block' && result.reason) {
      return {entries:[...event.entries,{type:'custom_message',customType:'pararepo-continuation',
        content:result.reason,display:false}],continue:true};
    }
  });

  pi.on('agent_settled', (event, ctx) => {
    if (!turn) return;
    observe('Stop', ctx, {pararepo_observed_end:true, interrupted:event.aborted === true});
    turn = undefined;
  });
}
