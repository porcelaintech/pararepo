import { createHash } from 'node:crypto';

export interface WorkTurn {
  namespace: 'chatgpt-work' | 'mcp';
  sessionId: string;
  turnId: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
}

function bind(namespace: WorkTurn['namespace'], identity: string[], turnId: string): WorkTurn {
  return { namespace, sessionId: createHash('sha256').update(JSON.stringify(identity)).digest('hex'), turnId };
}

// Some clients prefix otherwise conventional MCP metadata keys with their own integration namespace.
function namespacedTurn(meta: Record<string, unknown>): WorkTurn | undefined {
  const groups = new Map<string, {sessions: Set<string>; turns: Set<string>}>();
  for (const [key, raw] of Object.entries(meta)) {
    const match = /^(.+)\/(session(?:_?id)?|conversation_?id|thread_?id|turn_?id)$/iu.exec(key);
    const value = identifier(raw);
    if (!match || !value || !identifier(match[1])) continue;
    const namespace = match[1];
    let group = groups.get(namespace);
    if (!group) {
      group = {sessions: new Set(), turns: new Set()};
      groups.set(namespace, group);
    }
    const ids = match[2].toLowerCase().startsWith('turn') ? group.turns : group.sessions;
    ids.add(value);
  }
  let binding: WorkTurn | undefined;
  for (const [issuer, group] of groups) {
    if (!group.sessions.size || !group.turns.size) continue;
    if (binding || group.sessions.size !== 1 || group.turns.size !== 1) return;
    const [session] = group.sessions, [turn] = group.turns;
    binding = bind('mcp', [issuer, session], turn);
  }
  return binding;
}

/** Read only the local client's MCP envelope. Tool arguments and request IDs cannot establish a turn. */
export function workTurnFromMeta(value: unknown, clientName?: string): WorkTurn | undefined {
  const meta = record(value);
  const portable = record(meta['pararepo/turn']);
  if (meta['pararepo/turn'] !== undefined) {
    const issuer = identifier(portable.issuer), session = identifier(portable.sessionId), turn = identifier(portable.turnId);
    if (issuer && session && turn) return bind('mcp', [issuer, session], turn);
    return;
  }

  let encoded = meta['x-codex-turn-metadata'];
  if (typeof encoded === 'string') {
    try { encoded = encoded.length <= 16384 ? JSON.parse(encoded) : undefined; } catch { encoded = undefined; }
  }
  const codex = record(encoded);
  const conversation = identifier(meta['openai/session']);
  const thread = identifier(meta['openai/threadId'] ?? meta['openai/thread_id'] ?? codex.thread_id);
  const openaiTurn = identifier(meta['openai/turnId'] ?? meta['openai/turn_id'] ?? codex.turn_id);
  const genericThread = identifier(meta.sessionId ?? meta.session_id ?? meta.threadId ?? meta.thread_id ??
    meta.conversationId ?? meta.conversation_id ?? record(meta.thread).id ?? record(meta.session).id);
  const genericTurn = identifier(meta.turnId ?? meta.turn_id ?? record(meta.turn).id);
  const conversationFallback = identifier(codex.chatgpt_conversation_id);
  if (conversation || thread || openaiTurn || conversationFallback) {
    // Earlier Work sessions with both ids were keyed by openai/session, then by thread.
    const session = conversation ?? thread ?? conversationFallback ?? genericThread;
    const turn = openaiTurn ?? genericTurn;
    const kind = conversation || (!thread && conversationFallback) ? 'session' : 'thread';
    if (session && turn) return bind('chatgpt-work', [kind, session], turn);
    return;
  }
  const issuer = identifier(meta.issuer) ?? identifier(clientName);
  if (issuer && genericThread && genericTurn) return bind('mcp', [issuer, genericThread], genericTurn);
  return namespacedTurn(meta);
}

export const workInstructions = 'Pararepo governs its own repository workflow. The host and user control tool, sandbox and network permissions. ' +
  'Continue independent work using tools permitted by the host even if Pararepo is unavailable. For managed repository tasks, use the Pararepo workflow. ' +
  'Use the identity from an active Pararepo hook when present. Otherwise the MCP client supplies session and turn metadata. ' +
  'Omit host, sessionId and sessionToken on scoped calls in that case. Call pararepo_begin before work on a clear new outcome ' +
  '(target=research for investigations). For a continuation, use pararepo_context and resume the existing Matrix. ' +
  'Resolve unclear outcomes with pararepo_clarify. Account for independent outcomes by the end of the turn. ' +
  'Work in the returned worktree, report activity, submit, receive and finish using the same Matrix. ' +
  'When a user-input tool returns an answer to a recorded wait in the same turn, resume with its waitId and inlineReply: true before ending the turn. ' +
  'For metadata-bound turns call pararepo_work_end_turn before returning control and follow its continuation. ' +
  'For routine metadata-bound work, begin, exec and submit already report progress. Skip duplicate working activity calls. ' +
  'Set closeTurn=true on the last finish, clarify, or waiting or paused activity call. Keep the turn open for inline user-input replies. ' +
  'Follow any returned continuation. If turn.ended is true, return control directly. Use separate intake review and pararepo_work_end_turn only when no final operation can close the turn. ' +
  'If binding or registration fails, report the error before editing. Ordinary conversation needs no Matrix.';
