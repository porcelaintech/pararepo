// Persisted receipts and shared overviews may come from another edition.
// Translate only recognized product messages at the display boundary.
type MatrixText = {
  title: string; target: string; stage: string; reason: string | null; repoIds: string[];
  delivery: { summary: string } | null;
};

const englishEdition = false;

function englishReceipt(matrix: MatrixText, summary: string): string {
  if (matrix.target === 'research' && summary === '已交付这项研究的固定报告。')
    return 'The verified research report is ready.';
  const installation = ' · 已验证本机安装';
  if (matrix.target === 'release' && summary.endsWith(installation))
    return summary.slice(0, -installation.length) + ' · Local installation verified';
  if (matrix.target !== 'repo_accepted' || !summary.startsWith(matrix.title)) return summary;

  const count = matrix.repoIds.length;
  const details = summary.slice(matrix.title.length);
  if (details === '：已在隔离环境验证全部 ' + count + ' 个仓库的固定来源，并生成可领取的成果。')
    return matrix.title + ': Verified the pinned sources for ' + count + ' ' +
      (count === 1 ? 'repository' : 'repositories') + ' in an isolated environment. The results are ready to download.';

  const combined = count > 1 ? '已用全部 ' + count + ' 个仓库的固定组合验证。' : '已完成组合验证。';
  const prefix = '已纳入约定的成果。' + combined + '验证环境为本机隔离环境。';
  if (!details.startsWith(prefix)) return summary;
  const measurements = details.slice(prefix.length).replace(/ ms，/gu, ' ms, ');
  const verified = count > 1 ? 'Verified the pinned sources from all ' + count + ' repositories together.' : 'Integration verification passed.';
  return matrix.title + ': The agreed outputs are ready. ' + verified + ' Verification ran in an isolated local environment.' +
    (measurements ? ' ' + measurements : '');
}

export function displayMatrix<T extends MatrixText>(matrix: T): T {
  if (!englishEdition) return matrix;
  let { reason, delivery } = matrix;
  if (reason && matrix.stage === 'superseded' && reason.startsWith('由「') && reason.endsWith('」交付替代'))
    reason = 'Superseded by the delivery of “' + reason.slice('由「'.length, -'」交付替代'.length) + '”.';
  if (delivery) {
    const summary = englishReceipt(matrix, delivery.summary);
    if (summary !== delivery.summary) delivery = { ...delivery, summary };
  }
  return reason === matrix.reason && delivery === matrix.delivery ? matrix : { ...matrix, reason, delivery };
}

const queueReasons = new Map([
  ['需求已由后续交付替代', 'A later delivery superseded this requirement.'],
  ['需求已修订或取消', 'This requirement was revised or canceled.'],
  ['等待需求恢复', 'Waiting for work to resume.'],
  ['等待新基线核验或重新整合', 'Waiting for verification of the new baseline or reintegration.'],
  ['等待依赖成果', 'Waiting for dependency outputs.'],
]);
export function displayRequest<T extends { state: string; reason: string | null; resources: string[] }>(request: T): T {
  if (!englishEdition || request.state !== 'queued' || !request.reason) return request;
  const resource = request.resources.find(id => request.reason === '等待资源 ' + id);
  const reason = resource ? 'Waiting for resource: ' + resource : queueReasons.get(request.reason);
  return reason ? { ...request, reason } : request;
}
