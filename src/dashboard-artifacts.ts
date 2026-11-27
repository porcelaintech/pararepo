type Archive = {id: string; repoId: string; source: string; installation?: unknown};

export function mergeDashboardArtifacts<T extends Archive>(local: T[], remote: T[]): T[] {
  const artifacts = new Map(local.map(archive => [archive.id, archive]));
  for (const authority of remote) {
    const {installation: _remoteReceipt, ...metadata} = authority;
    const old = artifacts.get(authority.id);
    const receipt = old?.repoId === authority.repoId && old.source === authority.source
      ? old.installation : undefined;
    artifacts.set(authority.id, {...metadata, ...(receipt === undefined ? {} : {installation:receipt})} as T);
  }
  return [...artifacts.values()];
}
