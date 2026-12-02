import { isClosedStage } from './store.ts';
import { LocalRuntime } from './local.ts';
import { runTaskCommand } from './executor.ts';
import { makeSharedOperations } from './remote-ops.ts';
import { join } from 'node:path';
import { validateInput, RpcError } from './transport.ts';
import type { RpcOperation, JsonSchema, RpcHandler } from './transport.ts';
import { SessionDiscovery, type SessionAttestation } from './discovery.ts';
import { makePeerResolver, PeerClient } from './peer.ts';
import { strengthenProjectProfile, type RequirementCheck } from './project-profile.ts';
import { dependencies, outputScopes, productContract, taskDisplay } from './input-contracts.ts';
import type { Dependency, MatrixDisplay, OutputScope, ProductContract, ReleaseRequirement } from './store.ts';
import { isExternalHost, isHostName, type HostName } from './hosts/identity.ts';
import { codexProjectRepository } from './hosts/codex-project.ts';
import { GovernanceError } from './git.ts';

const text: JsonSchema = { type: 'string', minLength: 1, maxLength: 8192 };
const words: JsonSchema = { type: 'array', items: text, minItems: 1, maxItems: 128 };
const sid = {
  sessionId: text,
  sessionToken: text,
  host: { type: 'string', description: 'Optional host hint. The active hook or local MCP session metadata identifies the task.' },
};
function operation(
  name: string,
  description: string,
  fields: Record<string, JsonSchema>,
  required: string[],
  write = true,
): RpcOperation {
  return {
    name: 'pararepo_' + name,
    description,
    inputSchema: { type: 'object', additionalProperties: false, properties: { ...sid, ...fields }, required },
    access: write ? 'write' : 'read',
    exposure: 'local',
  };
}
const deliveryRequirement: JsonSchema = { type: 'string', enum: ['archive', 'installed_desktop'] };
const checkList: JsonSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 20,
  items: {
    type: 'object',
    properties: {
      id: text,
      label: text,
      stages: { type: 'array', items: { type: 'string', enum: ['fork', 'integration', 'artifact'] } },
      program: { type: 'string', minLength: 1, maxLength: 65536 },
      environmentFrom: text,
      output: { type: 'object' },
      metric: { type: 'object' },
    },
    required: ['id', 'label', 'stages', 'program'],
    additionalProperties: false,
  },
};
const closeTurnOption: JsonSchema = {
  type: 'boolean',
  description: 'On the final operation of a metadata-bound MCP turn, review intake and close the turn after this operation succeeds.',
};
const local = [
  operation('work_end_turn', 'Fallback for metadata-bound MCP turns when no delivery, wait or pause operation can close the turn. Follow any continuation returned.', {}, []),
  operation('audit', 'Inspect the original checkout for uncommitted paths alongside bound task branches, outstanding edits, submissions and authority receipts.', {repoId:text}, ['repoId'], false),
  operation(
    'baselines',
    'Read stable, human-recognisable names and latest changes to distinguish alternative product baselines. Read-only.',
    { path: text },
    ['path'],
    false,
  ),
  operation(
    'cancel',
    'Record an explicit user cancellation and preserve the working evidence.',
    { matrixId: text, revision: { type: 'integer', minimum: 1 }, reason: text },
    ['matrixId', 'revision', 'reason'],
  ),

  operation(
    'add_check',
    'Before submission, append a requirement check using an unprefixed ID and an optional user-facing artifact. The program runs in the offline verifier. Use environmentFrom to select the dependency and container settings of a pinned check.',
    { matrixId: text, repoId: text, checks: checkList },
    ['matrixId', 'repoId', 'checks'],
  ),
  operation(
    'repair_check',
    'Trial a corrected Matrix check against the committed task source and bind it if it passes. Use the recorded check ID and current profile digest. Existing stages, output obligations and historical evidence are preserved. Submit again for normal acceptance.',
    {
      matrixId: text, repoId: text, revision: { type: 'integer', minimum: 1 },
      expectedProfileDigest: text, checkId: text, reason: text,
      program: { type: 'string', minLength: 1, maxLength: 65536 }, environmentFrom: text,
    },
    ['matrixId', 'repoId', 'revision', 'expectedProfileDigest', 'checkId', 'reason', 'program'],
  ),

  operation(
    'result',
    'Publish a verified immutable result for a specific dependency.',
    {
      matrixId: text,
      revision: { type: 'integer', minimum: 1 },
      repoId: text,
      outputKey: text,
      qualification: { type: 'string', enum: ['fixed_file', 'accepted_source', 'delivered_result'] },
      path: text,
      outputIndex: { type: 'integer', minimum: 0 },
    },
    ['matrixId', 'revision', 'repoId', 'outputKey', 'qualification'],
  ),
  operation(
    'dependencies',
    'Read the exact required results and their evidence.',
    { matrixId: text },
    ['matrixId'],
    false,
  ),
  operation(
    'revoke_result',
    'Withdraw a result that has lost its stated qualification, preserving its history.',
    {
      matrixId: text,
      revision: { type: 'integer', minimum: 1 },
      outputKey: text,
      qualification: text,
      reason: text,
    },
    ['matrixId', 'revision', 'outputKey', 'qualification', 'reason'],
  ),
  operation(
    'overview',
    'Read the current repositories, requirement statuses, queue and version facts.',
    {},
    [],
    false,
  ),
  operation(
    'begin',
    'Register one clarified independent user outcome. When the goal and repository are clear, call this before inspecting any source, including for read-only research (target=research). Give its scope and observable acceptance. If a material product choice is missing, use clarify and ask in the original chat first. Reuse the original ID for retries. Revise an open Matrix for changes to its outcome. Declare governing design/interface outputs and select the release endpoint when applicable. On the first operation in a multi-outcome turn, supply the complete turnOutcomes list of Matrix IDs and temporary clarification IDs.',
    {
      id: text,
      title: text,
      display: taskDisplay,
      goal: text,
      repoPaths: words,
      contract: productContract,
      targetRef: text,
      dependencies, outputScopes, deliveryRequirement, turnOutcomes: words,
      target: { enum: ['repo_accepted', 'research', 'release'], type: 'string' },
    },
    ['id', 'title', 'goal', 'repoPaths', 'contract'],
  ),
  operation(
    'clarify',
    'Record one independent outcome that needs a product decision, then ask in this original chat. Use its declared outcomeId if the turn has multiple outcomes. No Matrix is created. For a decision on an existing Matrix use activity awaiting_user.',
    { outcomeId: text, turnOutcomes: words, closeTurn: closeTurnOption }, [],
  ),
  operation(
    'intake_review',
    'Confirm that every independent outcome in the native turn has a Matrix or is waiting for an answer. Supply any additional stable outcome IDs in turnOutcomes. An incomplete plan cannot be closed. Ordinary discussion creates no Matrix.',
    { turnOutcomes: words }, [],
  ),
  operation(
    'context',
    'Read the existing Matrix, its worktrees and any pending user decision. Without a Matrix ID, include verified arguments for the current Codex project repository when available.',
    { matrixId: text },
    [],
    false,
  ),
  operation(
    'activity',
    'Record the current execution of this Matrix. Use working when work starts or resumes and report planned or developing when known. Report ready_to_edit only when the implementation plan is explicitly settled and editing has not begun. Use awaiting_user with a brief shareable question before asking for a decision. After the user answers in the original conversation, resume with working and the exact waitId. If a user-input tool returns the answer during the same turn, also set inlineReply to true. Use paused only when the user explicitly pauses the work.',
    {
      closeTurn: closeTurnOption,
      matrixId: text,
      revision: { type: 'integer', minimum: 1 },
      state: { type: 'string', enum: ['working', 'awaiting_user', 'paused'] },
      phase: { type: 'string', enum: ['planned', 'ready_to_edit', 'developing'] },
      question: { type: 'string', minLength: 1, maxLength: 240 },
      waitId: text,
      inlineReply: { type: 'boolean', description: 'Set to true only after the host returns a user-input answer to this wait during the current turn.' },
    },
    ['matrixId', 'revision', 'state'],
  ),
  operation(
    'exec',
    'Run ordinary commands in the registered isolated task worktree. Use this for task file access when the host cannot write to the returned worktree. Supply executable and arguments as separate array elements.',
    { matrixId: text, repoId: text, argv: words },
    ['matrixId', 'repoId', 'argv'],
  ),
  operation(
    'resolve_conflict',
    'List unresolved files for this Matrix’s blocked reception request. To resolve it, provide a replacement text or null (delete) for each file. Pararepo commits the resolution in the private integration worktree. Retry reception to verify and accept it.',
    {
      matrixId: text, repoId: text, requestId: text,
      resolutions: { type: 'array', minItems: 1, maxItems: 128, items: {
        type: 'object', additionalProperties: false, required: ['path', 'content'],
        properties: {
          path: text,
          content: { type: ['string', 'null'], maxLength: 65536 },
        },
      } },
    },
    ['matrixId', 'repoId', 'requestId'],
  ),
  operation(
    'submit',
    'Submit this requirement’s private edits and run real fork checks. Check returned state; submission alone is not delivery.',
    { matrixId: text, repoId: text, paths: words, message: text },
    ['matrixId', 'repoId'],
  ),
  operation(
    'receive',
    'Claim the oldest eligible work, verify its exact combination, accept, and synchronize its baseline. Repeat for pending repos; never assume receipt on error.',
    { repoId: text, key: text, batchLimit: { type: 'integer', minimum: 1, maximum: 16 } },
    ['repoId', 'key'],
  ),
  operation(
    'finish',
    'Verify accepted sources and obtain the real product evidence. For a metadata-bound research delivery, Pararepo commits the specified report if it is the only pending change. Present the returned reply and links in the original conversation.',
    {
      matrixId: text,
      closeTurn: closeTurnOption,
      research: {
        type: 'object',
        properties: { repoId: text, path: text, label: text },
        required: ['repoId', 'path'],
        additionalProperties: false,
      },
    },
    ['matrixId'],
  ),
  operation(
    'external',
    'Verify an externally advanced authority before using it for a new task.',
    { repoId: text, observed: text, checks: checkList },
    ['repoId'],
  ),
  operation(
    'retire',
    'Retire only reconstructible clean worktrees after delivery, respecting all outstanding references.',
    { matrixId: text },
    ['matrixId'],
  ),
  operation(
    'revise',
    'Revise an existing requirement before acceptance, keeping the stable ID and previous revision.',
    {
      matrixId: text,
      revision: { type: 'integer', minimum: 1 },
      title: text,
      display: taskDisplay,
      goal: text,
      dependencies, outputScopes, deliveryRequirement,
      reason: text,
      contract: productContract,
    },
    ['matrixId', 'revision', 'reason'],
  ),
  operation(
    'withdraw',
    'Withdraw a submitted request before revising its effective inputs.',
    { requestId: text, reason: text },
    ['requestId', 'reason'],
  ),
  operation(
    'release_pin',
    'Lock a versioned source selection. Default desktop releases stop for fixed submissions awaiting acceptance. Name the required received changes for a partial release.',
    { matrixId: text, releaseId: text, primaryRepoId: text, requiredMatrixIds: words },
    ['matrixId', 'releaseId'],
  ),
  operation(
    'release_build',
    'Verify and freeze the artifact for an already pinned release. No deployment or formal user acceptance.',
    { releaseId: text, label: text },
    ['releaseId', 'label'],
  ),
  operation('release_install_verify', 'Read back the installed macOS application and its running service, then seal its installation receipt.',
    { matrixId: text, releaseId: text, applicationPath: text }, ['matrixId','releaseId','applicationPath']),
  operation(
    'release_show',
    'Read facts about a pinned or frozen release.',
    { releaseId: text },
    ['releaseId'],
    false,
  ),
  operation(
    'performance',
    'Compare two verified performance results with matching input, environment and timing boundary.',
    { beforeId: text, afterId: text, checkId: text },
    ['beforeId', 'afterId', 'checkId'],
    false,
  ),
];
export function makeApplication(
  rt: LocalRuntime,
  onHandshake?: (host: HostName) => void,
  discovery = new SessionDiscovery(rt.home),
  adapterSession?: {host?: string; sessionId:string; sessionToken:string},
) {
  const shared = makeSharedOperations({
    store: rt.store,
    stateRoot: rt.home,
    workRoot: join(rt.home, 'transfer'),
    getLocalRepo(id) {
      try {
        const r = rt.root(id);
        return r.shared ? { cwd: r.cwd, binding: JSON.parse(r.shared), profileDigest: r.profile } : null;
      } catch {
        return null;
      }
    },
  });
  const resolver = makePeerResolver(rt),
    peer = new PeerClient(rt.home);
  const operations = [...local, ...shared.operations, ...resolver.operations];
  const handler: RpcHandler = async (name, args, ctx) => {
    const op = operations.find((x) => x.name === name);
    if (!op) throw new RpcError('unknown_operation', 'Unknown Pararepo operation', 404);
    validateInput(op.inputSchema, args);
    if (shared.operations.some((x) => x.name === name) || resolver.operations.some((x) => x.name === name)) {
      if (ctx.transport === 'stdio')
        throw new RpcError(
          'use_native_workflow',
          'Use the ordinary native workflow tools on the paired host.',
          403,
        );
      return resolver.operations.some((x) => x.name === name)
        ? resolver.handler(name, args, ctx)
        : shared.handler(name, args, ctx);
    }
    if (ctx.transport === 'http')
      throw new RpcError('local_only', 'This operation is available on the native host only.', 403);
    const s = (k: string) => args[k] as string;
    try {
      let session = ctx.transport === 'local' ? s('sessionId') || 'local-cli' : '';
      let nativeSession: SessionAttestation | undefined;
      let endMetadataTurn: ((review: boolean) => { ended: boolean; continuation?: string; pendingOutcomes?: string[] }) | undefined;
      let currentTurn: Pick<SessionAttestation, 'promptSequence' | 'promptEnded'> | undefined;
      if (
        ctx.transport === 'stdio' &&
        !['pararepo_overview', 'pararepo_performance', 'pararepo_release_show'].includes(name)
      ) {
        if (adapterSession && (!adapterSession.sessionToken || !adapterSession.sessionId ||
          (args.sessionId !== undefined && s('sessionId') !== adapterSession.sessionId) ||
          (args.sessionToken !== undefined && s('sessionToken') !== adapterSession.sessionToken)))
          throw new RpcError('host_session_mismatch', 'The requested session differs from this local adapter connection.', 403);
        const nativeId = process.env.CODEX_THREAD_ID;
        const nativeBound = nativeId && discovery.currentPrompt('codex', nativeId);
        const useMetadata = !adapterSession && !nativeBound && args.sessionToken === undefined && ctx.workTurn;
        if (useMetadata) {
          if (args.sessionId !== undefined)
            throw new RpcError('host_session_mismatch', 'The MCP client supplies the session identity.', 403);
          const bound = discovery.observeWorkTurn(useMetadata);
          session = bound.key;
          currentTurn = bound;
          rt.store.endPreviousTurnActivity(session, bound.promptSequence);
          endMetadataTurn = review => {
            const pending = rt.pendingIntakeOutcomes(session, bound.promptSequence);
            if (pending.length) return { ended: false, pendingOutcomes: pending,
              continuation: 'Register or clarify the outstanding outcomes, then review intake before ending this turn.' };
            if (review && !bound.promptEnded) rt.reviewIntakeTurn(session, bound.promptSequence);
            const continuation = !bound.promptEnded && rt.continuation(session, bound.promptSequence);
            if (continuation) return { ended: false, continuation };
            discovery.endWorkTurn(useMetadata, bound.promptSequence);
            rt.store.endTurnActivity(session, bound.promptSequence);
            rt.endIntakeTurn(session, bound.promptSequence);
            return { ended: true };
          };
          if (name === 'pararepo_work_end_turn') return endMetadataTurn(false);
          if (bound.promptEnded && op.access === 'write')
            throw new RpcError('host_turn_ended', 'Continue this operation in the next Work turn.', 409);
        } else {
          if (!adapterSession && !nativeBound && !ctx.workTurn && args.sessionToken === undefined &&
              !isHostName(args.host) && (!nativeId || args.host !== undefined))
            throw new RpcError('work_turn_unavailable', 'The connection supplied neither a native binding nor MCP session and turn metadata.', 409);
          const host = adapterSession?.host ?? s('host');
          nativeSession = discovery.resolve({
            host,
            environment: { CODEX_THREAD_ID: adapterSession ? undefined : nativeId },
            sessionToken: adapterSession?.sessionToken ?? s('sessionToken'),
            claimedSessionId: adapterSession?.sessionId ?? s('sessionId'),
            requireEligible: name === 'pararepo_begin',
          });
          if (adapterSession) {
            const requested = discovery.credentialHostHint(args.host);
            if (!isExternalHost(nativeSession.host) || (requested && requested !== nativeSession.host))
              throw new RpcError('host_session_mismatch', 'The requested session differs from this adapter connection.', 403);
          }
          session = nativeSession.key;
          currentTurn = nativeSession;
          try { onHandshake?.(nativeSession.host); }
          catch { process.stderr.write('Pararepo could not record the host connection status.\n'); }
        }
      }
      if (name === 'pararepo_work_end_turn' || (args.closeTurn === true && !endMetadataTurn))
        throw new RpcError('work_turn_required', 'This operation needs a metadata-bound MCP turn.', 409);
      if (args.closeTurn === true && name === 'pararepo_activity' && args.state === 'working')
        throw new RpcError('invalid_arguments', 'An activity can close the turn only when waiting for the user or pausing.', 400);
      const withTurnClose = <T extends object>(value: T) => args.closeTurn === true && endMetadataTurn
        ? { ...value, turn: endMetadataTurn(true) }
        : value;
      if (name === 'pararepo_overview') return rt.overview({discoverLabels:false});
      if (name === 'pararepo_audit') return rt.repositoryAudit(s('repoId'));
      const planIntake = () => {
        if (currentTurn?.promptSequence && !currentTurn.promptEnded && Array.isArray(args.turnOutcomes))
          rt.planIntakeOutcomes(session, currentTurn.promptSequence, args.turnOutcomes as string[]);
      };
      const recordIntake = (outcome: string, action: 'matrix' | 'clarification' = 'matrix') => {
        if (currentTurn?.promptSequence && !currentTurn.promptEnded)
          rt.recordIntakeAction(session, currentTurn.promptSequence, outcome, action);
      };
      if (name === 'pararepo_intake_review') {
        if (!currentTurn?.promptSequence || currentTurn.promptEnded)
          throw new Error('Review intake during the current turn in the original native conversation.');
        planIntake();
        rt.reviewIntakeTurn(session, currentTurn.promptSequence);
        return { reviewed: true };
      }
      if (name === 'pararepo_clarify') {
        if (!currentTurn?.promptSequence || currentTurn.promptEnded)
          throw new Error('Ask during the current turn in the original native conversation.');
        planIntake();
        if (args.outcomeId) recordIntake(s('outcomeId'), 'clarification');
        rt.waitForIntakeAnswer(session, currentTurn.promptSequence);
        return withTurnClose({ awaitingClarification: true });
      }
      if (name === 'pararepo_begin') {
        if (currentTurn && (!currentTurn.promptSequence || currentTurn.promptEnded))
          throw new RpcError('host_turn_required', 'Register a requirement during a current user turn in this native conversation.', 409);
        planIntake();
        const input = {
          id: s('id'), title: s('title'), goal: s('goal'),
          display: args.display as MatrixDisplay | undefined,
          contract: args.contract as ProductContract,
          target: args.target as 'repo_accepted' | 'research' | 'release' | undefined,
          repoPaths: args.repoPaths as string[], targetRef: s('targetRef'),
          dependencies: args.dependencies as Dependency[] | undefined, sessionId: session,
          outputScopes: args.outputScopes as OutputScope[] | undefined,
          deliveryRequirement: args.deliveryRequirement as ReleaseRequirement | undefined,
        };
        const result = await rt.trackRegistration(session, input, async () => {
          const routed = await peer.route(name, args, session);
          if (routed.handled) return routed.value;
          if (input.target === 'release' && !input.deliveryRequirement && !rt.bindings(input.id).length)
            throw new Error('Select the release endpoint: installed_desktop for an installed Pararepo app, or archive for a frozen artifact.');
          const begun = await rt.begin(input);
          if (currentTurn?.promptSequence && !currentTurn.promptEnded && begun.matrix.stage === 'developing' &&
              (!begun.matrix.activity || ['unknown', 'idle'].includes(begun.matrix.activity.state))) {
            try {
              begun.matrix = rt.store.recordActivity({
                matrixId: begun.matrix.id, revision: begun.matrix.revision, sessionId: session,
                state: 'working', promptSequence: currentTurn.promptSequence,
                phase: input.target === 'research' ? 'planned' : 'developing',
              });
            } catch { /* Registration is already complete. Observation can be reacquired. */ }
          }
          return begun;
        }).catch(error => {
          if ((error instanceof GovernanceError || error instanceof RpcError) &&
              error.code === 'repository_path' && input.repoPaths.length === 1 && nativeSession) {
            const hint = codexProjectRepository(nativeSession);
            if (hint) throw new RpcError(
              error instanceof RpcError ? error.code : 'workflow_requires_attention',
              error.message + ' If this outcome refers to the current Codex project, retry pararepo_begin with the same ID and these verified repository arguments: ' + JSON.stringify(hint),
              error instanceof RpcError ? error.status : 409,
            );
          }
          throw error;
        });
        recordIntake(input.id);
        return result;
      }
      const projectRepository = name === 'pararepo_context' && !args.matrixId && nativeSession
        ? codexProjectRepository(nativeSession) : null;
      const routed = await peer.route(name, args, session);
      if (routed.handled) {
        if (name === 'pararepo_revise') recordIntake(s('matrixId'));
        if (name === 'pararepo_finish' && args.closeTurn === true) {
          recordIntake(s('matrixId'));
          return withTurnClose(routed.value as object);
        }
        if (projectRepository) return { ...routed.value as object, projectRepository };
        return routed.value;
      }
      if (
        ctx.transport === 'stdio' &&
        args.matrixId &&
        rt.store.getMatrix(s('matrixId')).sessionId !== session
      )
        throw new Error('The Matrix belongs to another native conversation.');
      if (name === 'pararepo_activity') {
        if (!currentTurn || currentTurn.promptEnded)
          throw new Error('Record activity during a current turn in the original native conversation.');
        const matrix = rt.store.recordActivity({
          matrixId: s('matrixId'),
          revision: Number(args.revision),
          sessionId: session,
          promptSequence: currentTurn.promptSequence,
          state: args.state as 'working' | 'awaiting_user' | 'paused',
          phase: args.phase as 'planned' | 'ready_to_edit' | 'developing' | undefined,
          question: s('question'),
          waitId: s('waitId'),
          inlineReply: args.inlineReply === true,
        });
        const selected = rt.select(session, matrix.id);
        recordIntake(matrix.id);
        return withTurnClose(selected);
      }
      if (
        args.matrixId && ['pararepo_exec', 'pararepo_resolve_conflict', 'pararepo_add_check', 'pararepo_repair_check', 'pararepo_submit', 'pararepo_revise',
          'pararepo_finish', 'pararepo_release_pin'].includes(name)
      ) {
        const state = rt.store.getMatrix(s('matrixId')).activity?.state;
        if (state === 'awaiting_user') throw new Error('This Matrix is waiting for a decision in its original conversation.');
        if (state === 'paused') throw new Error('Resume the paused Matrix in its original conversation before continuing work.');
      }
      if (currentTurn?.promptSequence && !currentTurn.promptEnded && args.matrixId &&
          ['pararepo_exec', 'pararepo_submit', 'pararepo_finish'].includes(name)) {
        const m = rt.store.getMatrix(s('matrixId'));
        if (!isClosedStage(m.stage) && m.activity?.state !== 'awaiting_user' &&
            m.activity?.state !== 'paused') {
          try {
            rt.store.recordActivity({
              matrixId: m.id, revision: m.revision, sessionId: session, state: 'working',
              promptSequence: currentTurn.promptSequence,
            });
          } catch { /* Observation cannot prevent a governed operation. */ }
        }
      }
      if (name === 'pararepo_add_check') {
        const gate = (await import('./workflow.ts')).operationGate(
          rt,
          'submit:' + s('repoId') + ':' + s('matrixId'),
        );
        try {
          const m = rt.store.getMatrix(s('matrixId')),
            b = rt.assertBound(m.id, s('repoId'));
          if (rt.store.getOverview().queue.some((q) => q.matrixId === m.id && q.repoId === b.repoId))
            throw new Error('Withdraw or reconcile outstanding requests before changing effective checks.');
          const digest = await strengthenProjectProfile(
            rt.home,
            b.profile,
            args.checks as RequirementCheck[],
          );
          const changed = rt.db
            .prepare('UPDATE bindings SET profile=? WHERE matrixId=? AND repoId=? AND profile=?')
            .run(digest, m.id, b.repoId, b.profile);
          if (!changed.changes)
            throw new Error('The requirement check set changed; reread the binding and retry.');
          return { matrixId: m.id, repoId: b.repoId, profileDigest: digest };
        } finally {
          gate.close();
        }
      }
      if (name === 'pararepo_repair_check') {
        const { repairTaskCheck } = await import('./workflow.ts');
        return await repairTaskCheck(rt, {
          matrixId: s('matrixId'), repoId: s('repoId'), revision: Number(args.revision),
          expectedProfileDigest: s('expectedProfileDigest'), checkId: s('checkId'),
          reason: s('reason'), program: s('program'), environmentFrom: s('environmentFrom'),
        });
      }
      if (['pararepo_result', 'pararepo_revoke_result', 'pararepo_dependencies'].includes(name)) {
        const facts = await import('./facts.ts');
        if (name === 'pararepo_result') return await facts.publishResult(rt, args as any);
        if (name === 'pararepo_revoke_result') return await facts.revokePublishedResult(rt, args as any);
        return await facts.readDependencies(rt, args as any);
      }
      if (name === 'pararepo_baselines') return rt.baselineChoices(s('path'));
      if (name === 'pararepo_cancel') {
        const cancelled = rt.store.cancelMatrix({
          matrixId: s('matrixId'),
          revision: Number(args.revision),
          reason: s('reason'),
        });
        recordIntake(s('matrixId'));
        return cancelled;
      }
      if (name === 'pararepo_context')
        return args.matrixId
          ? rt.select(session, s('matrixId'))
          : {
              sessionId: session,
              active: rt.store.activeMatricesForSession(session),
              workspaces: rt.lookup(session),
              ...(projectRepository && { projectRepository }),
            };
      if (name === 'pararepo_exec')
        return runTaskCommand({
          workspace: rt.assertBound(s('matrixId'), s('repoId')).path,
          argv: args.argv as string[],
        });
      if (name === 'pararepo_revise') {
        const revised = rt.store.reviseMatrix({
          id: s('matrixId'),
          expectedRevision: Number(args.revision),
          reason: s('reason'),
          ...(args.contract !== undefined && { contract: args.contract as ProductContract }),
          ...(args.dependencies !== undefined && { dependencies: args.dependencies as Dependency[] }),
          ...(args.outputScopes !== undefined && { outputScopes: args.outputScopes as OutputScope[] }),
          ...(args.deliveryRequirement !== undefined && { deliveryRequirement: args.deliveryRequirement as ReleaseRequirement }),
          ...(args.title !== undefined && { title: s('title') }),
          ...(args.display !== undefined && { display: args.display as MatrixDisplay }),
          ...(args.goal !== undefined && { goal: s('goal') }),
        });
        recordIntake(revised.id);
        return revised;
      }
      if (name === 'pararepo_withdraw') {
        if (
          ctx.transport === 'stdio' &&
          rt.store.getMatrix(rt.store.getRequest(s('requestId')).matrixId).sessionId !== session
        )
          throw new Error('This request belongs to a different session.');
        return rt.store.withdraw({ requestId: s('requestId'), reason: s('reason') });
      }
      if (name === 'pararepo_performance' || name.startsWith('pararepo_release_')) {
        const release = await import('./release-ops.ts');
        if (name === 'pararepo_release_pin') return await release.pinReleaseForMatrix(rt, args as any);
        if (name === 'pararepo_release_build' || name === 'pararepo_release_install_verify') {
          const {pin} = await release.getRelease(rt, {releaseId:s('releaseId')});
          if ((ctx.transport === 'stdio' && rt.store.getMatrix(pin.matrixId).sessionId !== session) ||
              (args.matrixId && s('matrixId') !== pin.matrixId)) throw new Error('Release belongs to another Matrix.');
          if (name === 'pararepo_release_install_verify') {
            const { verifyDesktopInstallation } = await import('./desktop-release.ts');
            return verifyDesktopInstallation(rt, {releaseId:pin.id, applicationPath:s('applicationPath')});
          }
          return await release.buildFrozenRelease(rt, args as any);
        }
        if (name === 'pararepo_release_show') return await release.getRelease(rt, args as any);
        return await release.compareStoredPerformance(rt, args as any);
      }
      const wf = await import('./workflow.ts');
      if (name === 'pararepo_submit') return await wf.submitTask(rt, args as any);
      if (name === 'pararepo_receive') return await wf.receiveNext(rt, { ...args, owner: session } as any);
      if (name === 'pararepo_resolve_conflict') {
        try {
          return wf.resolveTaskConflict(rt, args as Parameters<typeof wf.resolveTaskConflict>[1]);
        } catch (error) {
          if (error instanceof GovernanceError) throw new RpcError(error.code, error.message, 409);
          throw error;
        }
      }
      if (name === 'pararepo_finish') {
        const result = await wf.finishTask(rt, { ...args, saveResearchReport: Boolean(endMetadataTurn) } as any);
        recordIntake(s('matrixId'));
        return withTurnClose(result);
      }
      if (name === 'pararepo_external') return await wf.reviewExternal(rt, args as any);
      if (name === 'pararepo_retire') return await wf.retireTask(rt, args as any);
      throw new Error('Unknown local operation');
    } catch (e) {
      if (e instanceof RpcError) throw e;
      throw new RpcError(
        'workflow_requires_attention',
        e instanceof Error ? e.message : 'Operation could not be completed',
        409,
      );
    }
  };
  return { operations, handler, peer, close: () => peer.close() };
}
