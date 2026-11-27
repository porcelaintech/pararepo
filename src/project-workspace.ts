import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { discoverRepository, git, GovernanceError, isTaskBranch, resolveCommit } from './git.ts';
import { isRecord } from './transport.ts';

function smallFile(file: string, limit = 64 * 1024) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  return info?.isFile() && info.size <= limit ? readFileSync(file) : undefined;
}

function smallText(file: string) {
  return smallFile(file)?.toString('utf8');
}

function inside(root: string, path: string) {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

function declaredPath(root: string, value: unknown): string {
  if (typeof value !== 'string' || !value || isAbsolute(value) || /[\0\r\n]/u.test(value))
    throw new Error('Expected a relative workspace path.');
  const path = resolve(root, value);
  if (path === root || !inside(root, path))
    throw new Error('The workspace path must resolve inside the project.');
  return path;
}

function containedPath(root: string, value: unknown): string {
  const path = realpathSync(declaredPath(root, value));
  if (path === root || !inside(root, path)) throw new Error('The workspace path leaves the project.');
  return path;
}

function workspaceDeclaration(path: string) {
  if (!isAbsolute(path)) return null;
  try {
    const root = realpathSync(path);
    const manifest = readRecord(smallText(join(root, 'CANONICAL.json')));
    return manifest.schema_version === 2 && Object.hasOwn(manifest, 'git_common_dir_relative') ? { root, manifest } : null;
  } catch { return null; }
}

export function projectWorkspace(path: string, strict = false) {
  const declaration = workspaceDeclaration(path);
  if (!declaration) return null;
  const { root, manifest } = declaration;
  try {
    if (!isRecord(manifest.identity) || typeof manifest.identity.branch_observed !== 'string')
      throw new Error('The workspace branch is missing.');

    const targetRef = 'refs/heads/' + manifest.identity.branch_observed;
    if (targetRef === 'refs/heads/' || isTaskBranch(targetRef)) throw new Error('The workspace branch is invalid.');
    const commonDir = containedPath(root, manifest.git_common_dir_relative);
    const sourceRoot = containedPath(root, manifest.canonical_entry);
    if (sourceRoot !== containedPath(root, manifest.canonical_target_relative)) throw new Error('The workspace source paths disagree.');
    const folderName = basename(root);
    // The root README can supply the project's preferred capitalization.
    let heading: string | undefined;
    try { heading = smallText(join(root, 'README.md'))?.match(/^#[ \t]+([^\s]+)(?:\s|$)/mu)?.[1]; }
    catch { /* The project directory name is available without its README. */ }
    const name = heading?.toLowerCase() === folderName.toLowerCase() ? heading : folderName;
    return { root, name, commonDir, sourceRoot, targetRef };
  } catch {
    if (strict)
      throw new GovernanceError('repository_path', 'The project’s canonical source is unavailable. Check the source and Git paths in CANONICAL.json before retrying.');
    return null;
  }
}

type ProjectWorkspace = NonNullable<ReturnType<typeof projectWorkspace>>;

function readRecord(text: string | undefined) {
  const value: unknown = JSON.parse(text ?? 'null');
  if (!isRecord(value)) throw new Error('Expected a workspace record.');
  return value;
}

function realPath(path: string) {
  try { return realpathSync(path); } catch { return null; }
}

function snapshotRegistry(workspaceRoot: string, pointer: unknown) {
  try {
    const registry = readRecord(smallText(containedPath(workspaceRoot, pointer)));
    const path = registry.snapshots_root;
    if (typeof path !== 'string' || !isAbsolute(path)) return null;
    const root = realPath(path);
    return root && root !== workspaceRoot && inside(workspaceRoot, root) ? { root, registry } : null;
  } catch { return null; }
}

function registryMatches(workspace: ProjectWorkspace, entry: string, registry: Record<string, unknown>) {
  return registry.schema_version === 1 && registry.stable_entry === entry &&
    registry.resources_branch === workspace.targetRef.slice('refs/heads/'.length) &&
    [[registry.workspace_root, workspace.root], [registry.git_common_dir, workspace.commonDir],
      [registry.resources_root, workspace.sourceRoot]].every(([value, expected]) =>
      typeof value === 'string' && isAbsolute(value) && realPath(value) === expected);
}

function unverifiedStableSource(reason: string): never {
  throw new GovernanceError('stable_source_unavailable', reason);
}

function snapshotCommit(source: string) {
  try {
    const stable = readRecord(smallText(join(dirname(source), 'STABLE.json')));
    const manifestBytes = smallFile(join(dirname(source), 'SOURCE_MANIFEST.json'), 16 * 1024 * 1024);
    if (!manifestBytes) throw new Error('Snapshot source manifest is unavailable.');
    const manifest = readRecord(manifestBytes.toString('utf8'));
    if (stable.schema_version === 1 && typeof stable.source_root === 'string' &&
        isAbsolute(stable.source_root) && realPath(stable.source_root) === source &&
        typeof stable.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(stable.commit) &&
        typeof stable.source_id === 'string' && /^[a-f0-9]{64}$/u.test(stable.source_id) &&
        manifest.schema_version === 1 && manifest.source_id === stable.source_id &&
        isRecord(manifest.git) && manifest.git.commit === stable.commit && manifest.git.dirty === false &&
        createHash('sha256').update(manifestBytes).digest('hex') === stable.source_manifest_sha256) return stable.commit;
  } catch { /* An unreadable or incomplete proof cannot pin a Git commit. */ }
  return unverifiedStableSource('The stable snapshot metadata or source manifest could not be verified. Check STABLE.json and SOURCE_MANIFEST.json, then retry.');
}

function selectedStableSource(path: string) {
  if (!isAbsolute(path)) return null;
  const selected = resolve(path);
  const actual = realPath(selected);
  const ancestors = new Set<string>();
  for (const start of [selected, actual]) {
    if (!start) continue;
    for (let parent = start; !ancestors.has(parent); parent = dirname(parent)) ancestors.add(parent);
  }
  for (const parent of ancestors) {
    const declaration = workspaceDeclaration(parent);
    if (!declaration || declaration.manifest.stable_source_entry_relative === undefined) continue;
    const { root, manifest } = declaration;
    let entry: string;
    let sourceEntry: string;
    try {
      entry = declaredPath(root, manifest.stable_source_entry_relative);
      sourceEntry = declaredPath(root, manifest.canonical_entry);
    } catch { continue; }
    const snapshots = snapshotRegistry(root, manifest.workflow_registry_relative);
    const viaEntry = inside(entry, selected);
    const current = realPath(entry);
    const editable = realPath(sourceEntry);
    const viaCurrent = current && current !== root && inside(root, current) && current !== editable && actual &&
      (inside(current, actual) || (snapshots && actual === dirname(current)));
    const viaSnapshot = snapshots && !(editable && inside(snapshots.root, editable)) &&
      (inside(snapshots.root, selected) || (actual && inside(snapshots.root, actual)));
    if (!viaEntry && !viaCurrent && !viaSnapshot) continue;
    if (!current || !actual)
      unverifiedStableSource('The stable source entry or selected snapshot is unavailable. Restore the declared entry and retry.');
    const workspace = projectWorkspace(root);
    if (!workspace)
      unverifiedStableSource('The stable snapshot’s canonical Git source is unavailable. Restore the project’s Git checkout and retry.');
    if (current === workspace.sourceRoot && inside(current, actual)) return { workspace };
    if (!snapshots || current === snapshots.root || !inside(snapshots.root, current) ||
        inside(snapshots.root, workspace.sourceRoot) || !registryMatches(workspace, entry, snapshots.registry))
      unverifiedStableSource('The stable entry does not resolve inside the registered snapshot directory. Check the workspace registry before retrying.');
    const bundle = dirname(current);
    if (!inside(current, actual) && !(bundle !== snapshots.root && actual === bundle))
      throw new GovernanceError('needs_baseline', 'The selected snapshot is not the current stable source. Use the current stable entry or explicitly select a Git branch for the historical commit.');
    return { workspace, commit: snapshotCommit(current) };
  }
  return null;
}

export function selectRepositorySource(path: string, targetRef?: string) {
  const stable = selectedStableSource(path);
  const workspace = stable?.workspace ?? projectWorkspace(path, true);
  const repo = discoverRepository(workspace?.sourceRoot ?? path, { existingOnly: true });
  if (workspace && (!repo || repo.root !== workspace.sourceRoot || repo.commonDir !== workspace.commonDir || repo.bare))
    throw new GovernanceError(stable ? 'stable_source_unavailable' : 'repository_path', 'The project’s declared Git checkout does not match its canonical source. Check CANONICAL.json before retrying.');
  if (workspace && (repo?.branchRef !== workspace.targetRef || (targetRef && targetRef !== workspace.targetRef)))
    throw new GovernanceError('needs_baseline', 'The project’s canonical checkout does not match its declared branch. Confirm the workspace baseline before retrying.');
  if (stable?.commit && repo) {
    if (repo.head !== stable.commit)
      throw new GovernanceError('needs_baseline', 'The stable snapshot commit differs from the declared Git branch tip. Reconcile the stable entry and branch, or explicitly select the intended Git source.');
    resolveCommit(repo.root, stable.commit);
  }
  const wrapped = !repo && isAbsolute(path) ? wrappedCheckout(realPath(path)) : null;
  return { workspace, repo: repo ?? wrapped?.repo ?? null, snapshotBase: stable?.commit };
}

// Without a declaration, only a project directory with its own documentation
// and a single physical checkout supplies an outer identity. Git stays in the child.
function wrappedCheckout(root: string | null, expectedSource?: string) {
  if (!root || root === dirname(root)) return null;
  try {
    if (lstatSync(join(root, 'CANONICAL.json'), { throwIfNoEntry: false })) return null;
    const entries = readdirSync(root, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.'));
    const children = entries.filter(entry => !entry.isFile());
    if (children.length !== 1 || !children[0].isDirectory() ||
        !entries.some(entry => entry.isFile() && /\.md$/iu.test(entry.name))) return null;
    const source = join(root, children[0].name);
    if (expectedSource && source !== expectedSource) return null;
    const metadata = join(source, '.git');
    if (!lstatSync(metadata, { throwIfNoEntry: false })?.isDirectory() ||
        discoverRepository(root, { existingOnly: true })) return null;
    const repo = discoverRepository(source, { existingOnly: true });
    if (!repo?.head || repo.bare || repo.root !== source || repo.commonDir !== metadata) return null;
    return { root, name: basename(root), repo };
  } catch {
    return null;
  }
}

/** Resolve the product label without changing the Git checkout or its authority. */
export function repositoryProject(cwd: string, target: string | null, commonDir?: string) {
  if (!commonDir) {
    try {
      // Older registrations of linked checkouts may not have a recorded Git store.
      if (lstatSync(join(cwd, '.git'), { throwIfNoEntry: false })?.isFile())
        commonDir = discoverRepository(cwd, { existingOnly: true })?.commonDir;
    } catch { /* An unavailable checkout can still use its registered label. */ }
  }
  if (target) {
    const declared = workspaceForRepository(cwd, target, commonDir) ??
      (commonDir && workspaceForRepository(commonDir, target, commonDir));
    if (declared) return { root: declared.root, name: declared.name };
  }
  // The common directory identifies the primary checkout even from a linked worktree.
  const source = commonDir && basename(commonDir) === '.git' ? dirname(commonDir) : cwd;
  const wrapped = wrappedCheckout(dirname(source), source);
  return wrapped && (!commonDir || wrapped.repo.commonDir === commonDir)
    ? { root: wrapped.root, name: wrapped.name }
    : null;
}

/** Only a registered source in the declared Git store and baseline inherits the workspace name. */
export function workspaceForRepository(cwd: string, target: string, registeredCommonDir?: string) {
  for (let path = cwd; ; path = dirname(path)) {
    const workspace = projectWorkspace(path);
    if (workspace?.targetRef === target) {
      try {
        const commonDir = registeredCommonDir ?? realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
        if (commonDir === workspace.commonDir) return workspace;
      } catch { return null; }
    }
    if (path === dirname(path)) return null;
  }
}

// Resolve write destinations from the owner's workspace declaration. A candidate
// checkout and its proposed files cannot select a publication destination.
export function declaredPublicationEntry(cwd:string, targetRef:string) {
  const workspace = workspaceForRepository(cwd,targetRef);
  if (!workspace) return null;
  const declaration = workspaceDeclaration(workspace.root);
  const field = declaration?.manifest.stable_source_entry_relative;
  return field === undefined ? null : declaredPath(workspace.root, field);
}
export function declaredPublication(cwd: string, targetRef: string) {
  const workspace = workspaceForRepository(cwd, targetRef);
  if (!workspace) return null;
  const {manifest} = workspaceDeclaration(workspace.root)!;
  if (manifest.stable_source_entry_relative === undefined) return null;
  const entry = declaredPath(workspace.root, manifest.stable_source_entry_relative);
  if (realPath(entry) === workspace.sourceRoot) return null;
  const snapshots = snapshotRegistry(workspace.root, manifest.workflow_registry_relative);
  if (!snapshots || !registryMatches(workspace, entry, snapshots.registry) ||
      realPath(dirname(entry)) !== dirname(entry) || !lstatSync(entry).isSymbolicLink())
    unverifiedStableSource('Repair the declared stable snapshot and registry before publication.');
  const governance = snapshots.registry.governance_root;
  if (typeof governance !== 'string' || !inside(workspace.root, governance) ||
      governance === workspace.root || realPath(governance) !== governance)
    unverifiedStableSource('The snapshot registry needs an owned governance directory.');
  return {entry, snapshots:snapshots.root, governance, registryId:snapshots.registry.registry_id};
}
export function observedPublication(target: NonNullable<ReturnType<typeof declaredPublication>>) {
  const path = realpathSync(target.entry);
  if (!inside(target.snapshots, path) || path === target.snapshots)
    unverifiedStableSource('The active snapshot left the registered store.');
  return {path, commit:snapshotCommit(path)};
}
