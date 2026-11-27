import { createHash } from 'node:crypto';

export const managedHosts = ['codex', 'claude', 'deepseek'] as const;
export type ManagedHost = typeof managedHosts[number];
export type ExternalHost = `adapter.${string}`;
export type HostName = ManagedHost | ExternalHost;

export function isManagedHost(value: unknown): value is ManagedHost {
  return typeof value === 'string' && managedHosts.some(host => host === value);
}

export function isExternalHost(value: unknown): value is ExternalHost {
  return typeof value === 'string' && /^adapter\.[a-z0-9][a-z0-9-]{0,47}$/u.test(value);
}

export function isHostName(value: unknown): value is HostName {
  return isManagedHost(value) || isExternalHost(value);
}

/** Preserve existing adapter keys and keep arbitrary integration identifiers out of paths and session-key delimiters. */
export function externalHostId(id: string): ExternalHost {
  if (typeof id !== 'string' || !id.trim() || id.length > 256 || /[\x00-\x1f\x7f]/u.test(id))
    throw new Error('Supply a non-empty adapter identifier of at most 256 characters.');
  if (isExternalHost(id)) return id;
  const prefixed = 'adapter.' + id;
  if (isExternalHost(prefixed)) return prefixed;
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 40);
  return `adapter.client-${digest}`;
}
