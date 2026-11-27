import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverRepository, gitResult, GovernanceError } from './git.ts';
import { authorityState } from './workspaces.ts';

function referenceGuard(target: string) {
  const quoted = "'" + target.replaceAll("'", "'\\''") + "'";
  return `#!/bin/sh
[ "$1" = prepared ] || exit 0
export LC_ALL=C
awk -v target=${quoted} '
  $3 == target && $1 != $2 { previous = $1; nextHead = $2 }
  $3 == "refs/pararepo/repo" { stable = $1 " " $2 }
  $3 == "refs/pararepo/resources" { resources = $1 " " $2 }
  $3 == "refs/pararepo/pending" && $1 !~ /^0+$/ && $2 ~ /^0+$/ { consumed = 1 }
  index($3,"refs/pararepo/receipts/") == 1 && $1 ~ /^0+$/ && $2 !~ /^0+$/ {
    receipt[substr($3,length("refs/pararepo/receipts/")+1)] = 1
  }
  index($3,"refs/pararepo/receipt-sources/") == 1 && $1 ~ /^0+$/ {
    source[substr($3,length("refs/pararepo/receipt-sources/")+1)] = $2
  }
  END {
    if (nextHead == "") exit 0
    if (nextHead !~ /^0+$/ && consumed && stable == previous " " nextHead &&
        resources == previous " " nextHead) {
      for (id in source) if (receipt[id] && source[id] == nextHead) exit 0
    }
    exit 1
  }
' && exit 0
printf '%s\\n' 'Pararepo owns this target. Use the registered acceptance flow.' >&2
exit 1
`;
}

/** Opt-in protection of a checked-out local product branch. Existing hooks are preserved. */
export function protectLocalPublication(cwd: string, target: string, trusted: string | null) {
  const location = discoverRepository(cwd);
  const authority = authorityState(cwd);
  if (!location || !authority || authority.targetRef !== target ||
      authority.base !== trusted || authority.observedHead !== trusted)
    throw new GovernanceError('needs_baseline', 'Reconcile the registered target and trusted baseline before protecting publication.');
  if (gitResult(cwd, ['config', '--get', 'core.hooksPath']).status !== 1)
    throw new GovernanceError('existing_hook_configuration', 'Keep the existing Git hooks path. Reconcile its reference-transaction hook before protection.');
  const directory = join(location.commonDir, 'hooks');
  const directoryInfo = lstatSync(directory, { throwIfNoEntry: false });
  if (!directoryInfo?.isDirectory() || directoryInfo.isSymbolicLink())
    throw new GovernanceError('unsafe_hook_directory', 'Use the repository’s physical default hooks directory.');
  const path = join(directory, 'reference-transaction');
  const hook = referenceGuard(target);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) writeFileSync(path, hook, { flag: 'wx', mode: 0o755 });
  else if (!existing.isFile() || !(existing.mode & 0o111) || readFileSync(path, 'utf8') !== hook)
    throw new GovernanceError('existing_reference_hook', 'The existing reference-transaction hook was preserved. Reconcile it before protection.');
  return { target, trusted, path, state: 'protected' };
}
