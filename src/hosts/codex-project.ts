import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { discoverRepository } from '../git.ts';
import { repositoryProject, selectRepositorySource, workspaceForRepository } from '../project-workspace.ts';
import { isRecord } from '../transport.ts';
import type { HostName } from './identity.ts';

/** A Codex project can keep its metadata and its editable Git worktree in different directories. */
export function codexProjectRepository({ host, cwd }: { host: HostName; cwd: string }) {
  if (host !== 'codex' || !isAbsolute(cwd)) return null;
  try {
    const path = join(cwd, 'CANONICAL_REPO.json');
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) {
      const { repo, workspace } = selectRepositorySource(cwd);
      const project = workspace ?? (repo && repositoryProject(repo.root, repo.branchRef, repo.commonDir));
      return project && repo?.head ? { repoPaths: [cwd] } : null;
    }
    if (!file.isFile() || file.size > 64 * 1024) return null;
    const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(manifest) || manifest.schema_version !== 1) return null;

    const { canonical_entry: entry, git_common_dir: commonDir, branch_observed: branch } = manifest;
    if (typeof entry !== 'string' || !entry || entry === '.' || entry === '..' || /[/\\\x00-\x1f]/u.test(entry) ||
        typeof commonDir !== 'string' || !isAbsolute(commonDir) || /[\x00-\x1f]/u.test(commonDir) ||
        typeof branch !== 'string' || !branch || branch.startsWith('pararepo-task/')) return null;

    const source = realpathSync(join(cwd, entry));
    const repo = discoverRepository(source, { existingOnly: true });
    const targetRef = 'refs/heads/' + branch;
    if (!repo || repo.bare || repo.root !== source || !repo.head ||
        repo.commonDir !== realpathSync(commonDir) || repo.branchRef !== targetRef) return null;
    const workspace = workspaceForRepository(repo.root, targetRef, repo.commonDir);
    return { repoPaths: [workspace?.sourceRoot === repo.root ? workspace.root : repo.root], targetRef };
  } catch {
    // Optional project metadata must never prevent the native hook or explicit repository selection.
    return null;
  }
}
