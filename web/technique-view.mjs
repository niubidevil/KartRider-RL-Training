import { bendPhases, techniqueMetrics } from '../web-sim/technique-metrics.mjs';

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const element = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });

export function techniqueScores(analysis) {
  const content = document.createDocumentFragment();
  if (analysis?.version !== 1) return content;
  for (const [title, metrics] of techniqueMetrics) {
    const group = element('details');
    group.append(element('summary', title));
    const list = element('dl');
    list.className = 'task-race-metrics';
    for (const [key, label, units] of metrics) {
      const value = analysis.metrics?.[key];
      let text = '无样本';
      if (Number.isFinite(value)) text = number.format(value) + units;
      if (key === 'instantReleasePosition' && value) {
        text = Object.entries(bendPhases).map(([phase, name]) => `${name} ${number.format(value[phase] ?? 0)} 次`).join(' · ');
      }
      const row = element('div');
      row.append(element('dt', label), element('dd', text));
      list.append(row);
    }
    group.append(list);
    content.append(group);
  }
  return content;
}
