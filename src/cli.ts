#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pairPeer, allowPeerSources } from './peer.ts';
import { materializeSharedResult } from './remote-ops.ts';
import { localProjectControls } from './project-controls.ts';
import { LocalRuntime } from './local.ts';
import { repositoryLineage } from './repository-lineage.ts';
import { makeApplication } from './app.ts';
import { runMcpStdio, createHttpClient } from './transport.ts';
import { startServer } from './server.ts';
import { hasHostObservation, runHostHook } from './hosts/index.ts';
import { externalHostId, isHostName, isManagedHost } from './hosts/identity.ts';
import { createHostManager } from './hosts/manager.ts';
import { SessionDiscovery } from './discovery.ts';
import { workInstructions } from './hosts/work-turn.ts';
import { detectProjectProfile } from './project-profile.ts';
import { approveProfile, loadApprovedProfile, type SoftwareProfile } from './profile.ts';
import { registerShared, discoverSharedBinding, joinShared, uploadCandidate } from './shared.ts';
import type { SharedBinding } from './shared.ts';
import { displayMatrix, displayRequest } from './overview-language.ts';
import { mergeDashboardArtifacts } from './dashboard-artifacts.ts';

const here = fileURLToPath(import.meta.url);
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};
const help = `Pararepo ${version}
  serve [--host 127.0.0.1] [--port 0]    Open the printed URL for the project dashboard.
  agents                                List detected / configured / verified agent connections.
  install HOST | uninstall HOST          Connect / disconnect on this machine.
  mcp                                   Native MCP server on standard input/output.
  overview                              Read repository and requirement state.
  supersede-wait MATRIX REV REPLACEMENT REV
                                        Close an obsolete wait backed by a delivered replacement.
  tool NAME JSON                         Run a local operation, see "tools" for its arguments.
  tools                                 Print public operation specifications.
  profile REPO_ID FILE|--detect [--for-matrix ID]  Approve a reviewed local profile, optionally for an unqueued task.
  protect-publication REPO_ID            Protect a reconciled local target with its Git transaction guard.
  capacity REPO_ID SLOTS                  Set finite verification capacity for this repository.
  auto-receive REPO_ID on|off              Set automatic reception on the running local service.
  verify-desktop-install RELEASE_ID APP  Verify the installed app and running assets, then issue the installation receipt.
  observe-use RELEASE_ID INSTALLED_FILE  Verify a known installed artifact by its actual bytes.
  share REPO_ID REMOTE AUTHORITY_ID       Establish a shared Git authority binding.
  shared-discover DIR REMOTE REF AUTHORITY_ID
  pair URL                               Pair this machine to its authority using PARAREPO_TOKEN.
  allow-source DIR_OR_HTTPS_NAMESPACE     Trust an existing source location on this receiving host.
  shared-result REPO REQUEST CHECK DIR    Receive a verified artifact from the paired authority.
  shared-upload DIR BINDING_JSON COMMIT
  remote NAME JSON                       Call the authority at PARAREPO_URL using PARAREPO_TOKEN.
  hook HOST                             Read a native session event from the named integration.
  adapter NAME                          Print local adapter launch commands and initialize local state.
Use PARAREPO_HOME for an isolated state directory. Use the machine-local connection settings in the dashboard to connect installed native agents.`;
const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
function flag(args: string[], key: string, otherwise: string) {
  const i = args.indexOf('--' + key);
  return i < 0 ? otherwise : (args[i + 1] ?? otherwise);
}
function argsObject(arg: string | undefined): Record<string, unknown> {
  const a = JSON.parse(arg || '{}');
  if (!a || Array.isArray(a) || typeof a !== 'object') throw new Error('Expected a JSON object.');
  return a;
}
async function dashboardOverview(rt: LocalRuntime, peer: ReturnType<typeof makeApplication>['peer']) {
  const local = rt.overview({discoverLabels:false});
  const paired = peer.isPaired();
  const remote = paired ? (await peer.remoteOverview()) as (typeof local & { offline?: boolean }) | null : null;
  if (!remote) return { ...local, repos: rt.catalog.withRepoNames(local.repos), ...(paired && { offline: true }) };
  const merge = <T extends { id: string }>(a: T[], b: T[]) => [
    ...new Map([...a, ...b].map((x) => [x.id, x])).values(),
  ];
  return {
    ...local,
    offline: remote.offline ?? false,
    repos: rt.catalog.withRepoNames(merge(local.repos, remote.repos)),
    matrices: merge(local.matrices, remote.matrices.map(displayMatrix).map(m => remote.offline && m.activity?.state === 'working'
      ? { ...m, activity: { ...m.activity, state: 'unknown' as const, cause: 'offline' as const } } : m)),
    queue: merge(local.queue, remote.queue.map(displayRequest)),
    artifacts: mergeDashboardArtifacts(local.artifacts, remote.artifacts),
  };
}
export async function main(argv: string[]) {
  const [cmd, ...args] = argv;
  if (!cmd || ['help', '--help', '-h'].includes(cmd)) {
    console.log(help);
    return;
  }
  if (cmd === '--version' || cmd === 'version') {
    console.log(version);
    return;
  }
  const hookEvent = cmd === 'hook' ? JSON.parse(readFileSync(0,'utf8')) : null;
  if (cmd === 'hook' && !hasHostObservation(hookEvent)) return;
  const rt = new LocalRuntime();
  const mgr = createHostManager({
    home: homedir(),
    stateRoot: rt.home,
    nodePath: process.execPath,
    cliPath: here,
  });
  const sessions = new SessionDiscovery(rt.home);
  const adapterHost = process.env.PARAREPO_ADAPTER_HOST;
  const hasAdapterConnection = [adapterHost, process.env.PARAREPO_ADAPTER_SESSION_ID, process.env.PARAREPO_ADAPTER_SESSION_TOKEN]
    .some(value => value !== undefined);
  const adapterSession = cmd === 'mcp' && hasAdapterConnection ? {
    host:adapterHost, sessionId:process.env.PARAREPO_ADAPTER_SESSION_ID ?? '',
    sessionToken:process.env.PARAREPO_ADAPTER_SESSION_TOKEN ?? '',
  } : undefined;
  const app = makeApplication(rt, h => { if (isManagedHost(h)) mgr.observeHandshake(h); }, sessions, adapterSession);
  try {
    if (cmd === 'serve') {
      const { startAutoReception } = await import('./auto-reception.ts');
      const port = Number(flag(args, 'port', '0'));
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid server port.');
      const cert = process.env.PARAREPO_TLS_CERT_FILE,
        key = process.env.PARAREPO_TLS_KEY_FILE;
      const server = await startServer({
        ...app,
        localProjects: localProjectControls(rt,async()=>new Set((await dashboardOverview(rt,app.peer)).repos.map(r=>r.id))),
        localAgents: {
          list: () => mgr.list(),
          connect: async (h) => {
            sessions.install();
            return mgr.connect(h);
          },
          disconnect: (h) => mgr.disconnect(h),
        },
        assetsDir: resolve(dirname(here), '../ui/dist'),
        host: flag(args, 'host', '127.0.0.1'),
        port,
        readToken: process.env.PARAREPO_READ_TOKEN,
        writeToken: process.env.PARAREPO_WRITE_TOKEN,
        tls: cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined,
        overview: () => dashboardOverview(rt, app.peer),
        repositoryLineage: async page => {
          const root = rt.db.prepare('SELECT shared FROM roots WHERE id=?').get(page.repoId);
          if (root && !root.shared) return repositoryLineage(rt, page);
          return app.peer.remoteLineage(page);
        },
        overviewVersion: () => app.peer.isPaired() ? undefined : rt.overviewVersion(),
      });
      const stopReception = startAutoReception(rt);
      print({ url: server.url, pid: process.pid, version });
      await new Promise<void>((done) => {
        const quit = () => {
          process.off('SIGINT', quit);
          process.off('SIGTERM', quit);
          Promise.allSettled([server.close(), stopReception()]).then(() => done());
        };
        process.once('SIGINT', quit);
        process.once('SIGTERM', quit);
      });
      return;
    }
    if (cmd === 'mcp') {
      // The desktop installer can replace this path while a native chat keeps its MCP
      // process open. Load application modules before accepting requests so later calls
      // cannot combine the process's existing modules with code from the new bundle.
      await Promise.all([
        import('./workflow.ts'),
        import('./facts.ts'),
        import('./release-ops.ts'),
        import('./desktop-release.ts'),
        import('../scripts/package.mjs'),
      ]);
      await runMcpStdio({
        ...app, version, instructions: workInstructions,
        writeScope: (name, input) => {
          // A paired connection shares the receiver's policy and client selection.
          if (app.peer.isPaired()) return;
          if (name === 'pararepo_submit') return 'submit:' + input.repoId + ':' + input.matrixId;
          if (name === 'pararepo_receive') return 'receive:' + input.repoId;
        },
      });
      return;
    }
    if (cmd === 'adapter') {
      if (args.length !== 1) throw new Error('Supply one stable adapter identifier.');
      const id = externalHostId(args[0]);
      sessions.install();
      const launcher = {command:process.execPath, env:{PARAREPO_HOME:rt.home}};
      print({host:id, protocolVersion:1, events:{...launcher,args:[here,'hook',id]},
        mcp:{...launcher,args:[here,'mcp']}});
      return;
    }
    if (cmd === 'agents') {
      print(await mgr.list());
      return;
    }
    if (cmd === 'install' || cmd === 'uninstall') {
      const id = args[0];
      if (!isManagedHost(id)) throw new Error('This Agent uses the local adapter contract. Run adapter NAME for its launch commands.');
      if (cmd === 'install') sessions.install();
      print(await mgr[cmd === 'install' ? 'connect' : 'disconnect'](id));
      return;
    }
    if (cmd === 'hook') {
      const h = isHostName(args[0]) ? args[0] : externalHostId(hookEvent.issuer ?? args[0]);
      const raw = hookEvent;
      const observeIntake = (turn: NonNullable<ReturnType<SessionDiscovery['currentPrompt']>>) => {
        try { rt.observeIntakeTool(turn.key, turn.promptSequence, turn.cwd); }
        catch { /* Intake observation must not prevent activity refresh. */ }
      };
      const r = await runHostHook(h, raw, {
        observeTurnTool: async (c, turnId) => {
          const turn = sessions.currentPrompt(c.host, c.sessionId);
          if (!turn?.eligibleForNew || turn.promptEnded || turn.promptTurnId !== turnId) return;
          observeIntake({ ...turn, cwd: c.cwd });
          rt.observeTaskTool(turn.key, turn.promptSequence, c.cwd);
        },
        register: async (c, metadata) => {
          const result = sessions.record({ ...c, ...metadata });
          if (metadata.event === 'Stop' && result.promptSequence &&
              (!metadata.turnId || metadata.turnId === result.promptTurnId)) {
            const interrupted = raw.interrupted === true || raw.user_interrupt === true;
            rt.store.endTurnActivity(result.key, result.promptSequence, interrupted);
            if (!interrupted && metadata.turnId) rt.endIntakeTurn(result.key, result.promptSequence);
          }
          if (metadata.event === 'UserPromptSubmit' && result.isCurrentPrompt)
            rt.store.endPreviousTurnActivity(result.key, result.promptSequence);
          if (metadata.event === 'PostToolUse' && result.eligibleForNew) {
            if (result.promptSequence && !result.promptEnded && metadata.turnId && metadata.turnId === result.promptTurnId)
              observeIntake(result);
            const editGuidance = result.promptSequence && !result.promptEnded && (!metadata.turnId || metadata.turnId === result.promptTurnId)
              ? rt.observeTaskEdit(result.key, result.promptSequence, metadata.targetPaths) : undefined;
            for (const path of metadata.targetPaths) rt.sight(path);
            if (editGuidance) return {...result, editGuidance};
          }
          return result;
        },
        unfinished: async c => rt.unfinishedWork(c.host + ':' + c.sessionId),
        continueBeforeStop: async (c, turnId) => {
          const turn = sessions.currentPrompt(c.host, c.sessionId);
          if (!turn?.promptSequence || turn.promptEnded || (turnId && turn.promptTurnId !== turnId)) return null;
          return rt.continuation(turn.key, turn.promptSequence, !!turnId && turnId === turn.promptTurnId);
        },
        lookup: async (c) => [
          ...rt.lookup(c.host + ':' + c.sessionId),
          ...app.peer.lookup(c.host + ':' + c.sessionId),
        ],
      });
      if (r.stdout) print(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr + '\n');
      process.exitCode = r.code;
      return;
    }
    if (cmd === 'supersede-wait') {
      const [id, revision, replacementId, replacementRevision] = args;
      if (args.length !== 4 || !/^\d+$/u.test(revision) || !/^\d+$/u.test(replacementRevision))
        throw new Error('Use supersede-wait MATRIX REV REPLACEMENT REV.');
      const matrix = rt.supersedeWait(id, Number(revision), replacementId, Number(replacementRevision));
      print({ id: matrix.id, revision: matrix.revision, stage: matrix.stage, reason: matrix.reason });
      return;
    }
    if (cmd === 'overview') {
      print(await dashboardOverview(rt, app.peer));
      return;
    }
    if (cmd === 'tools') {
      print(app.operations);
      return;
    }
    if (cmd === 'tool') {
      print(await app.handler(args[0], argsObject(args[1]), { access: 'write', transport: 'local' }));
      return;
    }
    if (cmd === 'profile') {
      const repo = rt.root(args[0]);
      if (args[2] === '--for-external') {
        if (!args[1] || args[1] === '--detect' || args.length !== 6 || args[4] !== '--reason')
          throw new Error('Use profile REPO_ID FILE --for-external COMMIT --reason REASON.');
        const { approveExternalReviewProfile } = await import('./workflow.ts');
        print(await approveExternalReviewProfile(rt, {
          repoId: repo.id, observed: args[3], reason: args[5],
          profile: JSON.parse(readFileSync(args[1], 'utf8')) as SoftwareProfile,
        }));
        return;
      }
      const matrixId = args[2] === '--for-matrix' ? args[3] : undefined;
      const source = matrixId ? rt.assertBound(matrixId, repo.id).base : rt.store.getRepo(repo.id).trustedHead;
      const p: SoftwareProfile = args[1] === '--detect'
        ? (await detectProjectProfile(repo.cwd, source)).profile
        : JSON.parse(readFileSync(args[1], 'utf8'));
      if (args.length > 2 && (!matrixId || args.length !== 4)) throw new Error('Use --for-matrix with one Matrix ID.');
      if (!matrixId) {
        if (args[1] === '--detect' && !(await loadApprovedProfile(rt.home, repo.profile)).id.startsWith('auto-'))
          throw new Error('Review the existing repository profile before replacing it.');
        const profile = await approveProfile(rt.home, p);
        rt.db.prepare('UPDATE roots SET profile=? WHERE id=?').run(profile, repo.id);
        print({ repoId: repo.id, profile });
        return;
      }
      const { operationGate } = await import('./workflow.ts');
      const gate = operationGate(rt, 'submit:' + repo.id + ':' + matrixId);
      try {
        const binding = rt.assertBound(matrixId, repo.id);
        if (rt.store.getOverview().queue.some((q) => q.matrixId === matrixId && q.repoId === repo.id))
          throw new Error('Withdraw or reconcile outstanding requests before changing effective checks.');
        const approved = await loadApprovedProfile(rt.home, binding.profile);
        if (args[1] === '--detect' && !approved.id.startsWith('auto-'))
          throw new Error('Review the manually approved profile before replacing it.');
        const requirementChecks = approved.checks.filter(check => check.id.startsWith('req.'));
        const profile = await approveProfile(rt.home, { ...p, checks: [...p.checks, ...requirementChecks] });
        const changed = rt.db.prepare('UPDATE bindings SET profile=? WHERE matrixId=? AND repoId=? AND profile=?')
          .run(profile, matrixId, repo.id, binding.profile);
        if (!changed.changes) throw new Error('The requirement check set changed; reread the binding and retry.');
        const migration = {repoId:repo.id, matrixId, source, profile, previousProfile:binding.profile};
        rt.writeJournal('profile-change:' + matrixId + ':' + repo.id + ':' + binding.profile + ':' + profile, migration);
        print(migration);
      } finally {
        gate.close();
      }
      return;
    }
    if (cmd === 'protect-publication') {
      if (args.length !== 1) throw new Error('Supply the registered local repository ID.');
      const root = rt.root(args[0]);
      if (root.shared) throw new Error('Configure branch protection at the shared authority.');
      const { operationGate } = await import('./workflow.ts');
      const gate = operationGate(rt, 'receive:' + args[0]);
      try {
        const { declaredPublication, observedPublication } = await import('./project-workspace.ts');
        const target = declaredPublication(root.cwd, root.target);
        const trusted = rt.store.getRepo(args[0]).trustedHead;
        if (target && observedPublication(target).commit !== trusted)
          throw new Error('Reconcile the declared stable snapshot before protecting publication.');
        const { protectLocalPublication } = await import('./publication-protection.ts');
        print(protectLocalPublication(root.cwd, root.target, trusted));
      } finally {
        gate.close();
      }
      return;
    }
    if (cmd === 'capacity') {
      const f = await import('./facts.ts');
      print(await f.setProjectCapacity(rt, { repoId: args[0], slots: Number(args[1]) }));
      return;
    }
    if (cmd === 'auto-receive') {
      if (args.length !== 2 || !['on', 'off'].includes(args[1]))
        throw new Error('Use auto-receive REPO_ID on|off.');
      const { configureAutoReception } = await import('./auto-reception.ts');
      print(configureAutoReception(rt, args[0], args[1] === 'on'));
      return;
    }
    if (cmd === 'verify-desktop-install') {
      if (args.length !== 2) throw new Error('Supply a release ID and the installed application path.');
      const { verifyDesktopInstallation } = await import('./desktop-release.ts');
      print(await verifyDesktopInstallation(rt, { releaseId: args[0], applicationPath: resolve(args[1]) }));
      return;
    }
    if (cmd === 'observe-use') {
      const f = await import('./facts.ts');
      print(await f.observeInstalledUse(rt, { releaseId: args[0], installedPath: resolve(args[1]) }));
      return;
    }
    if (cmd === 'recover-capacity') {
      const f = await import('./facts.ts');
      print(await f.recoverCapacity(rt, { jobId: args[0], drainEvidence: args[1] }));
      return;
    }
    if (cmd === 'share') {
      const r = rt.root(args[0]);
      if (!args[2]) throw new Error('An explicit shared authority identity is required.');
      const binding: SharedBinding = {
        repoId: r.id,
        remote: args[1],
        authorityId: args[2],
        targetRef: r.target,
      };
      const observed = registerShared(r.cwd, binding);
      rt.setShared(r.id, binding);
      print({ binding, observed });
      return;
    }
    if (cmd === 'pair') {
      if (!process.env.PARAREPO_TOKEN)
        throw new Error('PARAREPO_TOKEN must contain the receiving authority token.');
      print(
        await pairPeer(rt.home, { url: args[0], token: process.env.PARAREPO_TOKEN, authorityId: args[1] }),
      );
      return;
    }
    if (cmd === 'allow-source') {
      print(allowPeerSources(rt, args[0]));
      return;
    }
    if (cmd === 'shared-result') {
      const call = createHttpClient({
        url: process.env.PARAREPO_URL || '',
        token: process.env.PARAREPO_TOKEN || '',
      });
      print(
        await materializeSharedResult({
          call,
          repoId: args[0],
          requestId: args[1],
          checkId: args[2],
          directory: resolve(args[3]),
        }),
      );
      return;
    }
    if (cmd === 'shared-discover') {
      print(discoverSharedBinding(args[0], { remote: args[1], targetRef: args[2], authorityId: args[3] }));
      return;
    }
    if (cmd === 'shared-upload') {
      const binding = JSON.parse(args[1]) as SharedBinding;
      joinShared(args[0], binding);
      print(uploadCandidate(args[0], binding, { commit: args[2] }));
      return;
    }
    if (cmd === 'remote') {
      const call = createHttpClient({
        url: process.env.PARAREPO_URL || '',
        token: process.env.PARAREPO_TOKEN || '',
      });
      print(await call(args[0], argsObject(args[1])));
      return;
    }
    throw new Error('Unknown command. Use pararepo help.');
  } finally {
    app.close();
    sessions.close();
    rt.close();
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(here))
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
