import {git, GovernanceError} from './git.ts';
import type {LocalRuntime} from './local.ts';
import type {JsonSchema} from './transport.ts';

const text: JsonSchema = {type:'string',minLength:1,maxLength:8192};
const words: JsonSchema = {type:'array',items:text,minItems:1,maxItems:128};
export const productContract: JsonSchema = {
  type: 'object', additionalProperties: false, required: ['scope', 'acceptance'],
  properties: {
    scope: { ...text, description: 'What behavior or deliverable is in scope for this one user outcome.' },
    acceptance: { ...text, description: 'The observable result the user can use to accept this outcome.' },
  },
};
export const taskDisplay: JsonSchema = {
  type: 'object', minProperties: 1, additionalProperties: false,
  description: 'User-facing labels for the repository flow chart. Supply the labels known for this task and omit unknown ones.',
  properties: {
    module: { type: 'string', minLength: 1, maxLength: 60, description: 'An established product area the user recognises, for example 工作台.' },
    name: { type: 'string', minLength: 1, maxLength: 120, description: 'A concise task label, for example 详情卡片. Keep the full requirement title in title.' },
  },
};
export const dependencies: JsonSchema = {
  type: 'array',
  maxItems: 64,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['producerId', 'revision', 'outputKey', 'qualification'],
    properties: {
      producerId: text,
      revision: { type: 'integer', minimum: 1 },
      outputKey: text,
      qualification: text,
      sha256: { type: 'string', minLength: 64, maxLength: 64 },
    },
  },
};
export const outputScopes: JsonSchema = { type: 'array', maxItems: 64, items: {
  type: 'object', additionalProperties: false, required: ['outputKey', 'qualification', 'paths'],
  properties: { outputKey: text, paths: words, qualification: { type: 'string', enum: ['fixed_file', 'delivered_result'] } },
} };

export async function verifyConsumedInputs(
  rt: Pick<LocalRuntime, 'home' | 'store'>,
  matrixId: string,
  binding: { root: string; base: string | null; repoId: string },
  candidate: string,
  scopes = rt.store.inputScopes(binding.repoId),
) {
  const matrix = rt.store.getMatrix(matrixId);
  if (!scopes.length && !matrix.dependencies.some(d => d.sha256)) return;
  // Use the task's original branch point when later changes have already reached the authority.
  const files = git(binding.root, binding.base
    ? ['diff', '--name-only', '--no-renames', '-z', binding.base + '...' + candidate, '--']
    : ['ls-tree', '-r', '-z', '--name-only', candidate]).split('\0').filter(Boolean);
  const { readDependencies } = await import('./facts.ts');
  const inputs = await readDependencies(rt, { matrixId });
  for (const scope of scopes) {
    const affected = scope.paths.some(path => files.some(file => file === path || file.startsWith(path + '/')));
    if (scope.producerId === matrixId || !affected) continue;
    const index = matrix.dependencies.findIndex(d => d.producerId === scope.producerId && d.revision === scope.revision &&
      d.outputKey === scope.outputKey && d.qualification === scope.qualification && !!d.sha256);
    if (inputs[index]?.state !== 'ready') {
      throw new GovernanceError('input_contract_changed', 'Reconcile ' + scope.outputKey + ' from ' + scope.producerId +
        ' revision ' + scope.revision + ' for ' + scope.paths.join(', ') +
        '. Verify the affected behavior and revise the consumer with the SHA-256 of the actual input.');
    }
  }
  for (const [index, dependency] of matrix.dependencies.entries()) {
    if (dependency.sha256 && inputs[index].state !== 'ready')
      throw new GovernanceError('stale_input', 'Fixed input is unavailable or changed: ' + dependency.outputKey);
  }
}
