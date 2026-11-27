import { RpcError } from './transport.ts';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { isHostName, isManagedHost, type HostName } from './hosts/identity.ts';
import type { WorkTurn } from './hosts/work-turn.ts';

export type DiscoveryHost = HostName;
export type HostEvent = 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop';
export type DiscoveryInput = {
  host: DiscoveryHost;
  sessionId: string;
  cwd: string;
  event: HostEvent;
  turnId?: string;
  source?: string;
};
export type SessionAttestation = {
  host: DiscoveryHost;
  sessionId: string;
  key: string;
  cwd: string;
  turnId: string | null;
  promptSequence: number;
  promptTurnId: string | null;
  promptEnded: boolean;
  eligibleForNew: boolean;
  preexisting: boolean;
};
export type SessionResolution = {
  host?: string;
  /** Only the environment inherited by this MCP subprocess. Never populate this from tool arguments. */
  environment?: { CODEX_THREAD_ID?: string };
  sessionToken?: string;
  claimedSessionId?: string;
  requireEligible?: boolean;
};

type Installation = { installed_at: number; secret: string };
type SessionRow = {
  host: DiscoveryHost;
  session_id: string;
  cwd: string;
  turn_id: string | null;
  eligible: number;
  preexisting: number;
};

function fail(code: string, message: string): never {
  throw new RpcError(code, message, code.startsWith('host_session_') ? 403 : 400);
}
function checkedId(value: string, label: string): string {
  if (typeof value !== 'string' || !value.length || value.length > 256 || /[\x00-\x1f\x7f]/u.test(value))
    fail('invalid_host_identity', 'Invalid ' + label);
  return value;
}
function hostName(host: DiscoveryHost): DiscoveryHost {
  if (!isHostName(host)) fail('invalid_host_identity', 'Use a configured native host or a local adapter ID (adapter.<name>).');
  return host;
}
function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
/** A local hook vouches for a native session. A user-visible claim or matching directory never does. */
export class SessionDiscovery {
  private readonly db: DatabaseSync;
  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'host-sessions.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS installation (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), installed_at INTEGER NOT NULL, secret TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS host_sessions (
        host TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT NOT NULL, turn_id TEXT,
        eligible INTEGER NOT NULL, preexisting INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        PRIMARY KEY(host,session_id)
      );
      CREATE TABLE IF NOT EXISTS host_prompts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT,
        UNIQUE(host,session_id,turn_id)
      );
      CREATE TABLE IF NOT EXISTS ended_host_prompts (seq INTEGER PRIMARY KEY);
    `);
  }
  close() {
    this.db.close();
  }

  /** Called by the installer; repeat installation preserves the original governance start. */
  install(at = Date.now()): number {
    if (!Number.isSafeInteger(at) || at < 0) fail('invalid_activation', 'Invalid installation time');
    this.db
      .prepare('INSERT OR IGNORE INTO installation VALUES(1,?,?)')
      .run(at, randomBytes(32).toString('hex'));
    return this.installation().installed_at;
  }
  private installation(): Installation {
    const state = this.db.prepare('SELECT installed_at,secret FROM installation WHERE singleton=1').get();
    if (!state)
      fail(
        'discovery_not_installed',
        'Complete the local Pararepo installation before registering native sessions.',
      );
    return state as Installation;
  }
  private get(host: DiscoveryHost, id: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM host_sessions WHERE host=? AND session_id=?').get(host, id) as
      | SessionRow
      | undefined;
  }
  private binding(row: SessionRow): SessionAttestation {
    const prompt = this.db.prepare(
      'SELECT seq,turn_id FROM host_prompts WHERE host=? AND session_id=? ORDER BY seq DESC LIMIT 1',
    ).get(row.host, row.session_id);
    return {
      host: row.host,
      sessionId: row.session_id,
      key: row.host + ':' + row.session_id,
      cwd: row.cwd,
      turnId: row.turn_id,
      promptSequence: Number(prompt?.seq ?? 0),
      promptTurnId: (prompt?.turn_id as string | undefined) ?? null,
      promptEnded: !!prompt && !!this.db.prepare('SELECT 1 FROM ended_host_prompts WHERE seq=?').get(prompt.seq),
      eligibleForNew: !!row.eligible,
      preexisting: !!row.preexisting,
    };
  }

  /** Consumes only host metadata. Caller must never pass a client-supplied hook or tool input here. */
  record(input: DiscoveryInput): SessionAttestation & { sessionToken: string; isCurrentPrompt: boolean } {
    const host = hostName(input.host),
      id = checkedId(input.sessionId, 'host session identifier');
    if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd) || input.cwd.includes('\0'))
      fail('invalid_host_directory', 'Expected an absolute native working directory.');
    if (!['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].includes(input.event))
      fail('invalid_host_event', 'Unrecognized native session event.');
    const cwd = resolve(input.cwd),
      turn = input.turnId ? checkedId(input.turnId, 'turn identifier') : null;
    const install = this.installation();
    const mac = createHmac('sha256', Buffer.from(install.secret, 'hex'))
      .update(host)
      .update('\0')
      .update(id)
      .digest('base64url');
    const sessionToken = 'pr_s_' + mac;
    const startup = input.event === 'SessionStart' && input.source === 'startup';
    const newPrompt = input.event === 'UserPromptSubmit';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.get(host, id);
      // A late first tool call may belong to pre-installation work. A later user prompt is
      // eligibility to register a genuinely NEW requirement, never a matrix creation event.
      this.db
        .prepare(
          `INSERT INTO host_sessions VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(host,session_id) DO UPDATE SET cwd=excluded.cwd, turn_id=COALESCE(excluded.turn_id,turn_id),
        eligible=MAX(eligible,excluded.eligible)`,
        )
        .run(
          host,
          id,
          cwd,
          turn,
          Number(newPrompt),
          Number(existing ? existing.preexisting : !startup),
          digest(sessionToken),
        );
      const latest = this.db.prepare(
        'SELECT seq,turn_id FROM host_prompts WHERE host=? AND session_id=? ORDER BY seq DESC LIMIT 1',
      ).get(host, id);
      if (newPrompt)
        this.db.prepare('INSERT OR IGNORE INTO host_prompts(host,session_id,turn_id) VALUES(?,?,?)')
          .run(host, id, turn);
      if (input.event === 'Stop' && latest && (!turn || latest.turn_id === turn))
        this.db.prepare('INSERT OR IGNORE INTO ended_host_prompts VALUES(?)').run(latest.seq);
      const current = this.binding(this.get(host, id)!);
      this.db.exec('COMMIT');
      return { ...current, sessionToken, isCurrentPrompt: newPrompt && current.promptSequence !== Number(latest?.seq ?? 0) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Native environment takes precedence. A scoped bearer issued via the hook covers hosts
   * whose MCP subprocess has no thread id. Caller may never supply an identity by cwd alone. */
  currentPrompt(host: DiscoveryHost, id: string) {
    const row = this.get(host, id);
    return row ? this.binding(row) : null;
  }
  /** A scoped call observes an executor-issued turn. It neither creates a Matrix nor issues a native hook credential. */
  observeWorkTurn({ namespace, sessionId, turnId }: WorkTurn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const latest = this.db.prepare('SELECT seq,turn_id FROM host_prompts WHERE host=? AND session_id=? ORDER BY seq DESC LIMIT 1')
        .get(namespace, sessionId);
      const match = this.db.prepare('SELECT seq FROM host_prompts WHERE host=? AND session_id=? AND turn_id=?')
        .get(namespace, sessionId, turnId);
      if (match && match.seq !== latest?.seq)
        fail('host_turn_superseded', 'This Work turn has ended. Continue in the current turn of the same conversation.');
      const seq = match?.seq ?? this.db.prepare('INSERT INTO host_prompts(host,session_id,turn_id) VALUES(?,?,?)')
        .run(namespace, sessionId, turnId).lastInsertRowid;
      if (!match && latest) this.db.prepare('INSERT OR IGNORE INTO ended_host_prompts VALUES(?)').run(latest.seq);
      const promptEnded = Boolean(match && this.db.prepare('SELECT 1 FROM ended_host_prompts WHERE seq=?').get(seq));
      this.db.exec('COMMIT');
      return { key: namespace + ':' + sessionId, promptSequence: Number(seq), promptEnded };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  endWorkTurn({ namespace, sessionId }: WorkTurn, promptSequence: number) {
    this.db.prepare(`INSERT OR IGNORE INTO ended_host_prompts
      SELECT seq FROM host_prompts WHERE host=? AND session_id=? AND seq=?`).run(namespace, sessionId, promptSequence);
  }
  /** Only a known credential namespace can conflict with a binding. Other names are descriptive hints. */
  credentialHostHint(value: unknown): HostName | undefined {
    if (!isHostName(value)) return;
    if (isManagedHost(value) || this.db.prepare('SELECT 1 FROM host_sessions WHERE host=? LIMIT 1').get(value)) return value;
  }
  resolve(input: SessionResolution): SessionAttestation {
    const hostHint = this.credentialHostHint(input.host);
    let tokenSession: SessionRow | undefined;
    if (input.sessionToken !== undefined) {
      if (typeof input.sessionToken !== 'string' || !/^pr_s_[A-Za-z0-9_-]{43}$/u.test(input.sessionToken))
        fail('host_session_unverified', 'Invalid native session binding.');
      tokenSession = this.db.prepare('SELECT * FROM host_sessions WHERE token_hash=?')
        .get(digest(input.sessionToken)) as SessionRow | undefined;
      if (!tokenSession || (hostHint && tokenSession.host !== hostHint))
        fail('host_session_mismatch', 'Native session binding does not match this connection.');
    }
    const env = input.environment ?? process.env;
    const host = tokenSession?.host ?? hostHint ?? 'codex';
    const nativeId = host === 'codex' && env.CODEX_THREAD_ID ? checkedId(env.CODEX_THREAD_ID, 'native thread id') : null;
    const native = nativeId ? this.get('codex', nativeId) : undefined;
    if (nativeId && !native)
      fail('host_session_unverified', 'This native thread has not registered a Pararepo hook event.');
    if (native && tokenSession && native.session_id !== tokenSession.session_id)
      fail('host_session_mismatch', 'Native session binding does not match this connection.');
    const row = native ?? tokenSession;
    if (!row)
      fail(
        'host_session_unverified',
        'Use the session binding supplied by the Pararepo hook in this conversation.',
      );
    if (input.claimedSessionId !== undefined && input.claimedSessionId !== row.session_id)
      fail('host_session_mismatch', 'The requested session differs from the verified native conversation.');
    if (input.requireEligible && !row.eligible)
      fail(
        'preexisting_work',
        'Wait for a post-installation user prompt before registering a new requirement.',
      );
    return this.binding(row);
  }
}
