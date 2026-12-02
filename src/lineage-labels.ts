import { gitResult } from './git.ts';
import type { LineagePresentationLabel } from './store.ts';

const path = '.pararepo/lineage-labels.json';
const palette = ['mint', 'violet', 'orange', 'blue', 'rose', 'olive', 'indigo', 'sand'];
const cache = new Map<string, ReadonlyMap<string, LineagePresentationLabel>>();
const empty: ReadonlyMap<string, LineagePresentationLabel> = new Map();

function label(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (text && [...text].length <= limit && !/[\u0000-\u001f\u007f]/u.test(text)) return text;
}

function parse(text: string): ReadonlyMap<string, LineagePresentationLabel> {
  const { tasks } = JSON.parse(text);
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) return empty;
  const result = new Map<string, LineagePresentationLabel>();
  for (const [id, fields] of Object.entries(tasks)) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
    const entry = fields as Record<string, unknown>;
    const module = label(entry.module,60), name = label(entry.name,120), compactName = label(entry.compactName,32);
    const colorIndex = typeof entry.color === 'string' ? palette.indexOf(entry.color) : -1;
    if (module || name || colorIndex >= 0)
      result.set(id,{...(module && {module}), ...(name && {name}), ...(compactName && {compactName}), ...(colorIndex >= 0 && {colorIndex})});
  }
  return result;
}

/** Presentation belongs to the current checkout; historic receipts retain their original titles and evidence. */
export function repositoryLineageLabels(cwd: string): ReadonlyMap<string, LineagePresentationLabel> {
  try {
    const tree = gitResult(cwd, ['--no-replace-objects', 'ls-tree', '-lz', 'HEAD', '--', path]);
    if (tree.status !== 0) return empty;
    const entry = /^100(?:644|755) blob ([0-9a-f]{40,64})\s+(\d+)\t/.exec(tree.stdout);
    if (!entry || Number(entry[2]) > 64 * 1024) return empty;
    const cached = cache.get(entry[1]);
    if (cached) return cached;
    const blob = gitResult(cwd, ['--no-replace-objects','cat-file','blob',entry[1]]);
    if (blob.status !== 0) return empty;
    const result = parse(blob.stdout);
    if (cache.size >= 32) cache.delete(cache.keys().next().value!);
    cache.set(entry[1],result);
    return result;
  } catch {
    return empty;
  }
}
