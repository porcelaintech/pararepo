import { isIP } from 'node:net';
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { workTurnFromMeta, type WorkTurn } from './hosts/work-turn.ts';

export type Args = Record<string, unknown>;
export type JsonSchema = {
  type?: string | string[];
  description?: string;
  title?: string;
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  [key: string]: unknown;
};

export interface RpcOperation {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchema;
  access: 'read' | 'write';
  /** Remote operations must accept portable identities rather than host paths or commands. */
  exposure?: 'local' | 'remote';
}

export interface RpcContext {
  transport: 'stdio' | 'http' | 'local';
  access: 'read' | 'write';
  requestId?: string | number;
  workTurn?: WorkTurn;
}
export type RpcHandler = (name: string, args: Args, context: RpcContext) => unknown | Promise<unknown>;

export class RpcError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.status = status;
  }
}

export const MAX_REQUEST_BYTES = 256 * 1024;
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;

export function isRecord(value: unknown): value is Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new RpcError('invalid_arguments', message, 400);
}

function matchType(value: unknown, type: string): boolean {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isRecord(value);
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

const forbiddenKey = (key: string) => ['__proto__', 'prototype', 'constructor'].includes(key);

/** Validates the simple, closed input shapes published by the product. Domain checks belong in the handler. */
export function validateInput(schema: JsonSchema, value: unknown, field = 'arguments', depth = 0): void {
  if (depth > 32) invalid('Input is nested too deeply.');
  const types = typeof schema.type === 'string' ? [schema.type] : schema.type;
  if (types && !types.some(type => matchType(value, type))) invalid('Invalid type for ' + field + '.');
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) invalid('Unrecognised value for ' + field + '.');
  if ('const' in schema && schema.const !== value) invalid('Unexpected value for ' + field + '.');
  if (typeof value === 'string') {
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? MAX_REQUEST_BYTES)) {
      invalid('Invalid text length for ' + field + '.');
    }
  }
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) {
    invalid('Number outside the allowed range for ' + field + '.');
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? MAX_REQUEST_BYTES)) {
      invalid('Invalid list size for ' + field + '.');
    }
    for (const item of value) validateInput(schema.items ?? {}, item, field + '[]', depth + 1);
  } else if (isRecord(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) invalid('Missing required field ' + field + '.' + key + '.');
    }
    for (const [key, child] of Object.entries(value)) {
      if (forbiddenKey(key)) invalid('Unrecognised field in ' + field + '.');
      const declared = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      if (!declared && schema.additionalProperties === false) invalid('Unrecognised field in ' + field + '.');
      const other = typeof schema.additionalProperties === 'object' ? schema.additionalProperties : {};
      validateInput(declared ?? other, child, declared ? field + '.' + key : field + '.*', depth + 1);
    }
  }
}

export function operationMap(operations: readonly RpcOperation[]): Map<string, RpcOperation> {
  const map = new Map<string, RpcOperation>();
  for (const op of operations) {
    if (!/^[a-zA-Z][A-Za-z0-9_.-]{0,63}$/.test(op.name) || map.has(op.name) || op.inputSchema.type !== 'object' ||
      !['read', 'write'].includes(op.access)) {
      throw new Error('Invalid or duplicate RPC tool definition.');
    }
    map.set(op.name, op);
  }
  return map;
}

export function isLoopback(host: string): boolean {
  const hostname = host.toLowerCase().replace(/^\[|\]$/g, '');
  return hostname === 'localhost' || hostname === '::1' || (isIP(hostname) === 4 && hostname.startsWith('127.'));
}

export function knownFailure(error: unknown): RpcError {
  if (error instanceof RpcError) return error;
  return new RpcError('operation_failed', 'The operation did not complete. Check the authority before retrying.', 500);
}

export function createHttpClient(config: {url: string; token: string; timeoutMs?: number}): (name: string, args: Args, context?: RpcContext) => Promise<unknown> {
  const endpoint = new URL(config.url);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !['', '/', '/rpc'].includes(endpoint.pathname)) {
    throw new Error('Use an authority origin without credentials, query or fragment.');
  }
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && isLoopback(endpoint.hostname))) {
    throw new Error('Remote authorities require HTTPS or a loopback tunnel.');
  }
  if (!config.token || /[\x00-\x20\x7f]/.test(config.token)) throw new Error('Invalid authority credential.');
  endpoint.pathname = '/rpc';
  return async (name, args) => {
    const body = JSON.stringify({operation: name, arguments: args});
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new RpcError('request_too_large', 'Request is too large.', 413);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(config.timeoutMs ?? 30000),
        headers: {'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + config.token},
        body,
      });
    } catch {
      // The remote transaction may already have committed. Never issue a second write automatically.
      throw new RpcError('authority_unconfirmed', 'No response from the authority. Reconcile the operation before retrying.', 503);
    }
    const contentType = response.headers.get('content-type')?.split(';')[0];
    if (contentType !== 'application/json' || !response.body) {
      await response.body?.cancel();
      throw new RpcError('invalid_reply', 'Authority did not return an application response.', 502);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    let reply: unknown;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_REPLY_BYTES) {
          await reader.cancel();
          throw new Error('too large');
        }
        chunks.push(value);
      }
      reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new RpcError('invalid_reply', 'Authority response was incomplete or unreadable. Check its operation record.', 502);
    } finally {
      reader.releaseLock();
    }
    if (!isRecord(reply)) throw new RpcError('invalid_reply', 'Invalid authority response.', 502);
    if (!response.ok) {
      const error = isRecord(reply.error) ? reply.error : {};
      throw new RpcError(typeof error.code === 'string' ? error.code : 'request_failed',
        typeof error.message === 'string' ? error.message : 'Authority request failed.', response.status);
    }
    if (!Object.hasOwn(reply, 'result')) throw new RpcError('invalid_reply', 'Authority response was missing its result.', 502);
    return reply.result;
  };
}

const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// These steps create or reconcile task records and preserve prior source and evidence.
// Keep commands, publication and other potentially destructive writes under host review.
const nonDestructiveTaskWrites = new Set([
  'pararepo_begin', 'pararepo_clarify', 'pararepo_intake_review', 'pararepo_activity',
  'pararepo_submit', 'pararepo_finish', 'pararepo_work_end_turn',
]);

async function* inputLines(input: Readable): AsyncGenerator<string | null> {
  let pending: Buffer[] = [];
  let size = 0;
  let oversize = false;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline === -1 ? bytes.length : newline;
      size += end - offset;
      if (size > MAX_REQUEST_BYTES) {
        oversize = true;
        pending = [];
      }
      if (!oversize && end > offset) pending.push(bytes.subarray(offset, end));
      if (newline === -1) break;
      if (oversize) yield null;
      else if (size) yield Buffer.concat(pending, size).toString('utf8');
      pending = [];
      size = 0;
      oversize = false;
      offset = end + 1;
    }
  }
  if (oversize) yield null;
  else if (size) yield Buffer.concat(pending, size).toString('utf8');
}

interface McpConfig {
  operations: readonly RpcOperation[];
  handler: RpcHandler;
  input?: Readable;
  output?: Writable;
  version?: string;
  instructions?: string;
  /** Writes with a known independent scope may run alongside other scoped writes. */
  writeScope?: (op: string, args: Record<string, unknown>) => string | undefined;
}

/** JSON-RPC MCP stdio. No credential or private filesystem location is emitted by this transport. */
export async function runMcpStdio(config: McpConfig): Promise<void> {
  const tools = operationMap(config.operations);
  const output = config.output ?? process.stdout;
  let initialized = false;
  let clientName: string | undefined;
  const pending = new Set<Promise<void>>();
  const receiptTools = new Set(['pararepo_context', 'pararepo_overview', 'pararepo_finish', 'pararepo_release_show']);
  let receiptTail = Promise.resolve();
  let receiptPending = 0;
  const scopedWrites = new Map<string, Promise<void>>();
  let globalWrite = Promise.resolve();
  let writeError: unknown;
  async function send(message: unknown) {
    const line = JSON.stringify(message);
    if (Buffer.byteLength(line) > MAX_REPLY_BYTES) throw new RpcError('result_too_large', 'Request a smaller result set.', 413);
    if (!output.write(line + '\n')) await once(output, 'drain');
  }
  function errorResponse(id: unknown, code: number, message: string) {
    return send({jsonrpc: '2.0', id, error: {code, message}});
  }
  for await (const line of inputLines(config.input ?? process.stdin)) {
    let request: unknown;
    try {
      if (line === null) throw new Error('oversize');
      request = JSON.parse(line);
    } catch {
      await errorResponse(null, -32700, 'Malformed or oversized JSON message.');
      continue;
    }
    if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      await errorResponse(null, -32600, 'Invalid JSON-RPC request.');
      continue;
    }
    const hasId = Object.hasOwn(request, 'id');
    if (!hasId) continue;
    const id = request.id;
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
      await errorResponse(null, -32600, 'Invalid request identifier.');
      continue;
    }
    const result = (value: unknown) => send({jsonrpc: '2.0', id, result: value});
    const params = isRecord(request.params) ? request.params : {};
    if (request.method === 'initialize') {
      if (initialized || typeof params.protocolVersion !== 'string') {
        await errorResponse(id, -32602, 'Invalid initialization request.');
        continue;
      }
      initialized = true;
      if (isRecord(params.clientInfo) && typeof params.clientInfo.name === 'string') clientName = params.clientInfo.name;
      const protocolVersion = supportedVersions.includes(params.protocolVersion) ? params.protocolVersion : supportedVersions[0];
      await result({protocolVersion, serverInfo: {name: 'pararepo', version: config.version ?? '1'}, capabilities: {tools: {listChanged: false}},
        ...(config.instructions && {instructions: config.instructions})});
      continue;
    }
    if (request.method === 'ping') {
      await result({});
      continue;
    }
    if (!initialized) {
      await errorResponse(id, -32002, 'Initialize the connection first.');
      continue;
    }
    if (request.method === 'tools/list') {
      await result({tools: [...tools.values()].map(({name, title, description, inputSchema, access, exposure}) => ({
        name, ...(title ? {title} : {}), description, inputSchema,
        annotations: {
          readOnlyHint: access === 'read',
          destructiveHint: access === 'write' && !(exposure === 'local' && nonDestructiveTaskWrites.has(name)),
          openWorldHint: exposure !== 'local',
        },
      }))});
      continue;
    }
    if (request.method !== 'tools/call') {
      await errorResponse(id, -32601, 'Unknown method.');
      continue;
    }
    const op = typeof params.name === 'string' ? tools.get(params.name) : undefined;
    const args = params.arguments ?? {};
    if (!op || !isRecord(args)) {
      await errorResponse(id, -32602, 'Unknown tool or invalid tool arguments.');
      continue;
    }
    try {
      validateInput(op.inputSchema, args);
    } catch (error) {
      await errorResponse(id, -32602, knownFailure(error).message);
      continue;
    }
    const receiptOperation = receiptTools.has(op.name) && !(op.name === 'pararepo_finish' && args.closeTurn === true);
    const laneSize = receiptOperation ? receiptPending : pending.size - receiptPending;
    if (laneSize >= 32) {
      await errorResponse(id, -32000, 'Too many pending requests on this connection. Retry after an active request completes.');
      continue;
    }
    const scope = !receiptOperation && op.access === 'write' ? config.writeScope?.(op.name, args) : undefined;
    const before = receiptOperation ? [receiptTail] : op.access === 'read' ? [] : scope
      ? [globalWrite, scopedWrites.get(scope)]
      : [globalWrite, ...scopedWrites.values()];
    const workTurn = workTurnFromMeta(params._meta, clientName);
    const task = Promise.all(before).then(async () => {
      try {
        const value = await config.handler(op.name, args, {transport: 'stdio', access: 'write', requestId: id as string | number,
          ...(workTurn && {workTurn})});
        await result({content: [{type: 'text', text: JSON.stringify(value ?? null)}]});
      } catch (error) {
        const failure = knownFailure(error);
        await result({isError: true, content: [{type: 'text', text: JSON.stringify({code: failure.code, message: failure.message})}]});
      }
    }).catch(error => { writeError ??= error; });
    pending.add(task);
    if (receiptOperation) {
      receiptPending++;
      receiptTail = task;
    } else if (scope) scopedWrites.set(scope, task);
    else if (op.access === 'write') globalWrite = task;
    void task.then(() => {
      pending.delete(task);
      if (receiptOperation) receiptPending--;
      if (scope && scopedWrites.get(scope) === task) scopedWrites.delete(scope);
    });
  }
  await Promise.all(pending);
  if (writeError) throw writeError;
}
