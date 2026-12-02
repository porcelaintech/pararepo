import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { ServerOptions as HttpsOptions } from 'node:https';
import { open, realpath } from 'node:fs/promises';
import { extname, relative, resolve, sep, isAbsolute } from 'node:path';
import type { AddressInfo } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_REQUEST_BYTES, MAX_REPLY_BYTES, RpcError, isLoopback, isRecord, knownFailure, operationMap, validateInput,
} from './transport.ts';
import type { RpcHandler, RpcOperation } from './transport.ts';

import type { LineagePage } from './repository-lineage.ts';
import type { CatalogOperation } from './project-controls.ts';

export type LocalAgentId = 'codex' | 'claude' | 'deepseek';
export interface LocalAgentControls {
  list: () => {hosts: unknown[]} | Promise<{hosts: unknown[]}>;
  connect: (id: LocalAgentId) => unknown | Promise<unknown>;
  disconnect: (id: LocalAgentId) => unknown | Promise<unknown>;
  allowCodexAlways: () => unknown | Promise<unknown>;
}
export interface ServerConfig {
  operations: readonly RpcOperation[];
  handler: RpcHandler;
  /** Must return an explicitly public dashboard projection, never the database rows verbatim. */
  overview: () => unknown | Promise<unknown>;
  repositoryLineage?: (page: LineagePage) => unknown | Promise<unknown>;
  /** Cheap local change marker. Undefined keeps ordinary polling (e.g. a paired authority). */
  overviewVersion?: () => string | undefined;
  /** Machine-local connection settings. Disabling or exposing remote RPC never delegates these. */
  localAgents?: LocalAgentControls;
  localProjects?: (op:CatalogOperation,args:Record<string,unknown>)=>Promise<unknown>;
  assetsDir?: string;
  host?: string;
  port?: number;
  readToken?: string;
  writeToken?: string;
  tls?: HttpsOptions;
  /** Used by TLS installations whose public host differs from their bind address. */
  allowedHosts?: string[];
}

const media = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.avif': 'image/avif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.wasm': 'application/wasm', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
}));

function bracket(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
}
function normalizeHost(host: string) {
  return host.toLowerCase().replace(/^\[|\]$/g, '');
}
function secureHeaders(response: ServerResponse): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
}
function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value ?? null);
  if (Buffer.byteLength(body) > MAX_REPLY_BYTES) throw new RpcError('result_too_large', 'Request a smaller result set.', 413);
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  response.end(body);
}
function sendError(response: ServerResponse, error: unknown) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) { response.destroy(); return; }
  const safe = knownFailure(error);
  if (safe.status === 401) response.setHeader('WWW-Authenticate', 'Bearer realm="Pararepo"');
  sendJson(response, safe.status, {error: {code: safe.code, message: safe.message}});
}

function tokenMatches(input: string, expected?: string): boolean {
  if (!expected || !input) return false;
  return timingSafeEqual(createHash('sha256').update(input).digest(), createHash('sha256').update(expected).digest());
}
function authenticate(req: IncomingMessage, config: ServerConfig): 'read' | 'write' {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) throw new RpcError('authentication_required', 'A credential is required.', 401);
  const token = auth.slice(7);
  if (tokenMatches(token, config.writeToken)) return 'write';
  if (tokenMatches(token, config.readToken)) return 'read';
  throw new RpcError('authentication_required', 'A valid credential is required.', 401);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0].toLowerCase() !== 'application/json') {
    throw new RpcError('invalid_media_type', 'Expected a JSON request.', 415);
  }
  if (Number(request.headers['content-length'] ?? 0) > MAX_REQUEST_BYTES) {
    throw new RpcError('request_too_large', 'Request is too large.', 413);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep the connection alive long enough to return a structured response for large streamed bodies.
  for await (const buf of request.iterator({destroyOnReturn: false})) {
    bytes += buf.length;
    if (bytes > MAX_REQUEST_BYTES) throw new RpcError('request_too_large', 'Request is too large.', 413);
    chunks.push(buf);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RpcError('invalid_json', 'Unreadable JSON request.', 400); }
}

const notFound = () => new RpcError('not_found', 'Not found.', 404);

async function serveAsset(root: string | undefined, rawPath: string, req: IncomingMessage, res: ServerResponse) {
  if (!root) throw notFound();
  let path: string;
  try { path = decodeURIComponent(rawPath); } catch { throw notFound(); }
  if (!path.startsWith('/') || path.includes('\\') || path.includes('\0') || path.split('/').some(part => part.startsWith('.'))) {
    throw notFound();
  }
  const filename = path === '/' ? 'index.html' : path.slice(1);
  const type = media.get(extname(filename).toLowerCase()) ??
    (filename.startsWith('assets/') ? 'application/octet-stream' : undefined);
  if (!type) throw notFound();
  let file;
  try {
    const full = await realpath(resolve(root, filename));
    const under = relative(root, full);
    if (!under || under === '..' || under.startsWith('..' + sep) || isAbsolute(under)) throw notFound();
    file = await open(full, 'r');
    const stat = await file.stat();
    if (!stat.isFile()) throw notFound();
    res.writeHead(200, {'Content-Type': type, 'Content-Length': stat.size});
    if (req.method === 'HEAD') res.end();
    else await pipeline(file.createReadStream({autoClose: false}), res);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw notFound();
  } finally { await file?.close(); }
}

/** Programmatic start. TLS clients share this authority; plain HTTP is available only on loopback. */
export async function startServer(config: ServerConfig): Promise<{url: string; close: () => Promise<void>}> {
  const host = normalizeHost(config.host ?? '127.0.0.1');
  const local = isLoopback(host);
  // SSH forwards end at a loopback socket. A credentialed authority is always RPC-only.
  const desktop = local && !config.readToken && !config.writeToken;
  const allowed = new Set<string>((config.allowedHosts ?? []).map(normalizeHost));
  if (local) {
    // Accept a browser connecting through an authorized local SSH tunnel as localhost, too.
    allowed.add('localhost'); allowed.add('127.0.0.1'); allowed.add('::1'); allowed.add(host);
  } else {
    if (!config.tls || !config.tls.key || !config.tls.cert || !config.readToken || !config.writeToken) {
      throw new Error('Shared binding requires TLS and separate read/write credentials.');
    }
    if (host !== '0.0.0.0' && host !== '::') allowed.add(host);
    if (!allowed.size) throw new Error('Set an explicit public host for this TLS authority.');
  }
  if (config.readToken && config.readToken === config.writeToken) throw new Error('Read and write credentials must differ.');
  for (const credential of [config.readToken, config.writeToken]) {
    if (credential !== undefined && (credential.length < 24 || /[\x00-\x20\x7f]/.test(credential))) {
      throw new Error('Use a strong credential of at least 24 characters.');
    }
  }
  const operations = operationMap(config.operations.filter(op => op.exposure === 'remote'));
  const root = config.assetsDir && desktop ? await realpath(config.assetsDir) : undefined;
  const protocol = config.tls ? 'https:' : 'http:';
  const csrfToken = randomBytes(32).toString('hex');
  const overviewEpoch = randomBytes(16);
  const pendingOverview = new Set<ServerResponse>();
  function overviewVersion() {
    const current = config.overviewVersion?.();
    if (current !== undefined)
      return createHash('sha256').update(overviewEpoch).update(current).digest('hex');
  }
  async function readOverview(req: IncomingMessage, res: ServerResponse) {
    let version = desktop ? overviewVersion() : undefined;
    const since = new URLSearchParams((req.url ?? '').split('?')[1]).get('since');
    if (version && since === version) {
      const disconnect = new AbortController();
      const abort = () => disconnect.abort();
      const until = performance.now() + 8000;
      pendingOverview.add(res);
      res.once('close', abort);
      try {
        while (since === version && performance.now() < until) {
          try { await delay(350, undefined, { signal: disconnect.signal }); }
          catch (error) { if (disconnect.signal.aborted) return; throw error; }
          version = overviewVersion();
        }
      } finally {
        res.off('close', abort);
        pendingOverview.delete(res);
      }
    }
    if (res.destroyed) return;
    // Stamp before reading so a concurrent commit can't disappear between a snapshot and the next wait.
    if (version) res.setHeader('X-Pararepo-Overview-Version', version);
    sendJson(res, 200, await config.overview());
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    secureHeaders(res);
    const authority = req.headers.host;
    let origin: URL;
    try {
      if (!authority || /[/@#?\s\\]/.test(authority)) throw new Error();
      origin = new URL(protocol + '//' + authority);
      if (!allowed.has(normalizeHost(origin.hostname))) throw new Error();
    } catch { throw new RpcError('host_not_allowed', 'Unrecognised request host.', 403); }
    const browserOrigin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if ((browserOrigin && browserOrigin !== origin.origin) || (site && site !== 'same-origin' && site !== 'none')) {
      throw new RpcError('origin_not_allowed', 'Cross-origin access is unavailable.', 403);
    }
    const rawPath = (req.url ?? '').split('?')[0];
    const settingsPage = rawPath === '/settings' || rawPath === '/settings/';
    const projectCatalog=rawPath==='/api/local/catalog'||rawPath.startsWith('/api/local/catalog/');
    if (desktop && config.localProjects && (rawPath==='/'||rawPath==='/index.html')) res.setHeader('Referrer-Policy','same-origin');
    if (projectCatalog || settingsPage || rawPath === '/api/local/agents' || rawPath.startsWith('/api/local/agents/')) {
      const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      if (!desktop || !isLoopback(peer) || !isLoopback(origin.hostname) || req.headers.forwarded ||
          Object.keys(req.headers).some(name => name.startsWith('x-forwarded-'))) throw notFound();
      if (settingsPage) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new RpcError('method_not_allowed', 'Use GET for local settings.', 405);
        // WebKit serializes a same-origin POST's Origin as null under no-referrer.
        // Keep the real origin for these confirmed local writes and omit cross-origin referrers.
        res.setHeader('Referrer-Policy', 'same-origin');
        await serveAsset(root, '/index.html', req, res);
        return;
      }
      if(projectCatalog){
        if(!config.localProjects)throw notFound();
        if(rawPath==='/api/local/catalog'&&req.method==='GET'){
          sendJson(res,200,{projects:await config.localProjects('list',{}),csrfToken});return;
        }
        const op=rawPath.slice('/api/local/catalog/'.length);
        if(!['create','add','rename-repo','choose-folder','choose-files','confirm-repo'].includes(op))throw notFound();
        if(req.method!=='POST')throw new RpcError('method_not_allowed','Use POST for a confirmed catalog action.',405);
        if(browserOrigin!==origin.origin||typeof req.headers['x-pararepo-csrf']!=='string'||!tokenMatches(req.headers['x-pararepo-csrf'],csrfToken))
          throw new RpcError('confirmation_required','刷新后重试。',403);
        const input=await readJson(req);if(!isRecord(input))throw new RpcError('invalid_request','Invalid catalog operation.',400);
        sendJson(res,200,{result:await config.localProjects(op as CatalogOperation,input)});return;
      }
      if (!config.localAgents) throw notFound();
      if (rawPath === '/api/local/agents') {
        if (req.method !== 'GET') throw new RpcError('method_not_allowed', 'Use GET for local agent discovery.', 405);
        const listing = await config.localAgents.list();
        sendJson(res, 200, {hosts: listing.hosts, csrfToken});
        return;
      }
      const match = /^\/api\/local\/agents\/(codex|claude|deepseek)\/(connect|disconnect|allow-always)$/.exec(rawPath);
      if (!match || (match[2] === 'allow-always' && match[1] !== 'codex')) throw notFound();
      if (req.method !== 'POST') throw new RpcError('method_not_allowed', 'Use POST to update an agent connection.', 405);
      const csrf = req.headers['x-pararepo-csrf'];
      if (browserOrigin !== origin.origin || typeof csrf !== 'string' || !tokenMatches(csrf, csrfToken)) {
        throw new RpcError('confirmation_required', 'Refresh local settings before confirming a connection change.', 403);
      }
      const argumentsValue = await readJson(req);
      if (!isRecord(argumentsValue) || Object.keys(argumentsValue).length !== 0) {
        throw new RpcError('invalid_request', 'Connection settings accept an empty JSON object.', 400);
      }
      const id = match[1] as LocalAgentId;
      const result = match[2] === 'allow-always' ? await config.localAgents.allowCodexAlways()
        : match[2] === 'connect' ? await config.localAgents.connect(id) : await config.localAgents.disconnect(id);
      sendJson(res, 200, {result: result ?? null});
      return;
    }
    const lineage = /^\/api\/repositories\/([a-zA-Z0-9_-]{1,220})\/lineage$/.exec(rawPath);
    if (lineage && config.repositoryLineage) {
      if (req.method !== 'GET') throw new RpcError('method_not_allowed', 'Use GET for repository lineage.', 405);
      if (!desktop) authenticate(req, config);
      const params = new URLSearchParams((req.url ?? '').split('?')[1]);
      const before = params.has('before') ? Number(params.get('before')) : undefined;
      const limit = params.has('limit') ? Number(params.get('limit')) : 20;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
          (before !== undefined && (!Number.isSafeInteger(before) || before < 1)))
        throw new RpcError('invalid_request', 'Invalid repository lineage page.', 400);
      const data = await config.repositoryLineage({repoId:lineage[1],before,limit});
      if (!data) throw notFound();
      sendJson(res, 200, data);
      return;
    }
    if (rawPath === '/api/overview') {
      if (req.method !== 'GET') throw new RpcError('method_not_allowed', 'Use GET for the dashboard.', 405);
      if (!desktop) authenticate(req, config);
      await readOverview(req, res);
      return;
    }
    if (rawPath === '/rpc') {
      if (req.method !== 'POST') throw new RpcError('method_not_allowed', 'Use POST for the RPC endpoint.', 405);
      const access = authenticate(req, config);
      const body = await readJson(req);
      if (!isRecord(body) || typeof body.operation !== 'string' || !isRecord(body.arguments) ||
        Object.keys(body).some(key => key !== 'operation' && key !== 'arguments')) {
        throw new RpcError('invalid_request', 'Expected operation and arguments.', 400);
      }
      const op = operations.get(body.operation);
      if (!op) throw notFound();
      if (op.access === 'write' && access !== 'write') throw new RpcError('requires_write', 'This action needs write permission.', 403);
      validateInput(op.inputSchema, body.arguments);
      const value = await config.handler(op.name, body.arguments, {transport: 'http', access});
      sendJson(res, 200, {result: value ?? null});
      return;
    }
    if (!desktop) throw notFound();
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new RpcError('method_not_allowed', 'Read-only interface.', 405);
    await serveAsset(root, rawPath, req, res);
  }
  function listener(req: IncomingMessage, res: ServerResponse) {
    void handle(req, res).catch(error => {
      if (!req.complete) {
        if (!res.headersSent) res.setHeader('Connection', 'close');
        req.resume();
      }
      sendError(res, error);
    });
  }
  const server = config.tls ? createHttpsServer(config.tls, listener) : createHttpServer(listener);
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 50;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(config.port ?? 0, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const name = host === '0.0.0.0' || host === '::' ? [...allowed][0] : host;
  return {
    url: protocol + '//' + bracket(name) + ':' + port,
    close: () => new Promise<void>((done, reject) => {
      for (const res of pendingOverview) res.destroy();
      server.close(err => err ? reject(err) : done());
      server.closeIdleConnections();
    }),
  };
}
