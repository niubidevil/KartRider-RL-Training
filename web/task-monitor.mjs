import { raceClock } from './shared.mjs';
import { kartFor, trackFor } from './race-selection.mjs';
import { paintKart } from './resource-gallery.mjs';
import { summarizeEpisodes, courseTitle } from './workbench.mjs';
import { schema } from '../web-sim/training-settings.mjs';
import { techniqueScores } from './technique-view.mjs';

export const stateLabel = { queued: '排队中', starting: '启动中', running: '训练中', pausing: '等待封存', evaluating: '评估中',
  paused: '已暂停', complete: '已完成', failed: '失败', cancelled: '已取消', imported: '已导入', ended: '已结束' };
export const element = (tag, text = '', className = '') => Object.assign(document.createElement(tag), { textContent: text, className });
export const action = (title, run) => Object.assign(element('button', title), { type: 'button', onclick: run });
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false });
const hours = seconds => Number.isFinite(seconds) ? number.format(seconds / 3600) + ' h' : '—';
export const started = job => job.createdAt ?? job.launches?.[0]?.time ?? job.changes?.[0]?.time;
export const dateLabel = value => value != null && Number.isFinite(new Date(value).getTime()) ? date.format(new Date(value)) : '未记录';
const finished = row => row?.outcome === 'finished' && Number.isFinite(row.timeMs);
const resultTime = row => finished(row) ? raceClock(row.timeMs) : row ? '未完赛' : '—';
const shown = (value, suffix = '') => Number.isFinite(value) ? number.format(value) + suffix : '—';
const sourceName = job => job.derivedFrom?.run ?? job.resume;
const sourceText = job => sourceName(job) ? '从 ' + sourceName(job) + ' 的封存继续' : job.imported ? '导入模型' : '从零开始';
export const bestTime = job => job?.monitor?.best?.timeMs ?? job?.fastest?.timeMs ?? job?.publication?.fastest?.timeMs;
const trackTitle = job => trackFor(job.track)?.title ?? job.track ?? '地图未记录';
const kartTitle = job => kartFor(job.kart)?.title ?? (job.kart == null ? '车型未记录' : '车型 ' + job.kart);
export const metric = (name, value) => {
  const cell = element('div');
  cell.append(element('dt', name), element('dd', value));
  return cell;
};

function thumbnail(job, kart) {
  const block = element('span', '', 'task-resource');
  const holder = element('span', '', 'task-thumb' + (kart ? ' kart' : ''));
  const glyph = element('span', kart ? '车' : '地');
  glyph.setAttribute('aria-hidden', 'true');
  const photo = element('img');
  photo.alt = '';
  photo.loading = 'lazy';
  if (kart) paintKart(photo, kartFor(job.kart));
  else if (job.track) {
    photo.src = '/api/track/photo?track=' + encodeURIComponent(job.track);
    photo.onerror = () => { photo.hidden = true; };
  } else photo.hidden = true;
  holder.append(glyph, photo);
  const name = kart ? kartTitle(job) : trackTitle(job);
  block.append(holder, element('span', name));
  block.title = name;
  return block;
}

function delta(value, base, title) {
  if (!Number.isFinite(value) || !Number.isFinite(base) || base <= 0) return null;
  const diff = value - base;
  const sign = diff > 0 ? '+' : '';
  const tag = element('small', sign + (diff / 1000).toFixed(3) + ' 秒 · ' + sign + (100 * diff / base).toFixed(2) + '%', 'task-delta');
  tag.dataset.direction = diff < 0 ? 'faster' : diff > 0 ? 'slower' : 'same';
  tag.title = title;
  tag.setAttribute('aria-label', title + ' ' + tag.textContent);
  return tag;
}

function score(title, row, compare) {
  const box = element('div', '', 'task-score');
  const head = element('div', '', 'task-score-head');
  head.append(element('span', title), element('strong', resultTime(row)));
  if (compare) head.append(compare);
  const stats = element('dl', '', 'task-race-metrics');
  stats.append(metric('碰撞', shown(row?.crashes, ' 次')), metric('油量', Number.isFinite(row?.endGauge) ? (row.endGauge * 100).toFixed(1) + '%' : '—'),
    metric('末500m', Number.isFinite(row?.final500Ms) ? (row.final500Ms / 1000).toFixed(3) + ' 秒' : '—'),
    metric('库存', shown(row?.endNitro, ' 个')));
  const details = element('details');
  details.dataset.metric = title;
  details.append(element('summary', '驾驶指标'), stats, techniqueScores(row?.techniques));
  box.append(head, details);
  return box;
}

function spark(values, median) {
  if (!values.length) return element('p', '还没有完赛成绩', 'trend-empty');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 400 84');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '最近 ' + values.length + ' 场完赛成绩曲线，越快的成绩位置越高');
  const part = (tag, attrs) => {
    const child = document.createElementNS(svg.namespaceURI, tag);
    for (const [key, value] of Object.entries(attrs)) child.setAttribute(key, value);
    svg.append(child);
  };
  const low = Math.min(...values), high = Math.max(...values);
  const y = value => high === low ? 42 : 8 + 68 * (value - low) / (high - low);
  const x = i => values.length === 1 ? 200 : 8 + i * 384 / (values.length - 1);
  part('line', { x1: 0, x2: 400, y1: y(median), y2: y(median), class: 'trend-median' });
  part('polyline', { points: values.map((v, i) => x(i) + ',' + y(v)).join(' '), fill: 'none', class: 'trend-path' });
  values.forEach((value, i) => part('circle', { cx: x(i), cy: y(value), r: i === values.length - 1 ? 3.5 : 2.2 }));
  return svg;
}

export function performancePanel(job, parent) {
  const monitor = job.monitor ?? {};
  const recent = (monitor.recent ?? []).slice(-10);
  const times = recent.filter(finished).map(row => row.timeMs);
  const { median } = summarizeEpisodes(recent);
  const best = monitor.best ?? (Number.isFinite(bestTime(job)) ? { outcome: 'finished', timeMs: bestTime(job) } : null);
  const latest = monitor.last ?? recent.at(-1);
  const panel = element('div', '', 'task-performance');
  if (!best && !latest && !recent.length) return element('p', '等待首次正式成绩', 'waiting-score');
  const scores = element('section');
  scores.setAttribute('aria-label', '成绩表现');
  scores.append(element('h4', '成绩'), score('最佳', best, delta(best?.timeMs, bestTime(parent), '相对上一代最好')),
    score('最近', latest, finished(latest) && delta(latest.timeMs, times.at(-2), '相对上一次完赛')));
  const trend = element('section', '', 'task-trend');
  trend.setAttribute('aria-label', '近期正式成绩趋势');
  const heading = element('h4', '近 10 场 · 中位数 ' + raceClock(median));
  const change = finished(latest) && delta(latest.timeMs, median, '相对近期中位数');
  if (change) heading.append(change);
  trend.append(heading, spark(times, median), element('small', times.length
    ? times.length + '/' + recent.length + ' 场 · 最好 ' + raceClock(Math.min(...times)) + ' · 最差 ' + raceClock(Math.max(...times))
    : '完赛 ' + times.length + ' / ' + recent.length + ' 场'));
  panel.append(scores, trend);
  return panel;
}

export function modelDownloads(job) {
  const available = job.monitor?.exports ?? { best: Boolean(job.recoverable && job.publication?.fastest), last: job.recoverable };
  return [['best', '导出最好模型'], ['last', '导出最后模型']].filter(([which]) => available[which]).map(([which, label]) => {
    const link = element('a', label, 'desk-link');
    link.href = '/api/models/' + encodeURIComponent(job.name) + '?which=' + which;
    link.download = '';
    return link;
  });
}

const raceTarget = job => job.targetRaces > 0 ? job.targetRaces : job.checkpointRaces > 0 ? job.checkpointRaces : null;

function recordedParameters(job) {
  const races = raceTarget(job);
  const unit = job.trainingSeconds ? '按小时' : races ? '按局' : job.steps ? '按步' : null;
  const rows = [
    ['course', '课程', courseTitle(job.course) ?? job.course?.phase ?? job.course],
    ['section', '专项赛段', job.focusSection], ['flying', '带速起步', job.flyingStart],
    ['unit', '训练单位', unit], ['races', '训练局数', races],
    ['seconds', '计划时长', job.trainingSeconds], ['steps', '计划步数', unit === '按步' ? job.steps : null],
    ['automatic', '固参自动', job.automatic], ['rate', '学习率', job.learningRate], ['seed', '种子', job.seed],
    ['device', '计算设备', job.device], ['cores', 'CPU 核数', job.cores],
    ...Object.entries(job.settings ?? {}).map(([key, value]) => ['settings.' + key, schema[key]?.label ?? key, value]),
  ];
  return new Map(rows.filter(([, , value]) => value != null).map(([key, label, value]) => [key, { label, value }]));
}

function parameterValue(key, value) {
  if (key === 'seconds') return number.format(value) + ' 秒';
  if (typeof value === 'boolean') return value ? '开' : '关';
  return Array.isArray(value) ? value.join('、') : String(value);
}

function parameters(job) {
  const table = element('dl', '', 'task-param-list');
  for (const [key, { label, value }] of recordedParameters(job)) table.append(metric(label, parameterValue(key, value)));
  if (!table.children.length) table.append(metric('训练参数', '未记录'));
  return table;
}

function compareParameters(job, parent) {
  const current = recordedParameters(job), previous = recordedParameters(parent);
  const diff = [];
  let shared = 0;
  for (const [key, { label, value }] of current) {
    if (!previous.has(key)) continue;
    shared++;
    const before = previous.get(key).value;
    if (JSON.stringify(value) !== JSON.stringify(before)) diff.push(label + ' ' + parameterValue(key, before) + ' → ' + parameterValue(key, value));
  }
  const messages = diff.length ? ['与上一代不同 · ' + diff.join('、')] :
    [shared ? '两代共同留存的 ' + shared + ' 项参数未见差异。' : '两代没有可对照的参数记录。'];
  const unpaired = [...new Set([...current.keys(), ...previous.keys()])].filter(key => !current.has(key) || !previous.has(key));
  if (unpaired.length) messages.push('仅一代留有记录，无法比较 · ' + unpaired.map(key => (current.get(key) ?? previous.get(key)).label).join('、'));
  return messages.map(message => element('p', message));
}

export function showLineage(job, all, dialog, list) {
  const chain = [];
  const seen = new Set();
  for (let entry = job; entry && !seen.has(entry.name); entry = all.get(sourceName(entry))) {
    seen.add(entry.name);
    const li = element('li');
    li.append(element('h3', (chain.length ? '上 ' + chain.length + ' 代' : '当前任务') + ' · ' + entry.name),
      element('p', [stateLabel[entry.status] ?? entry.status, dateLabel(started(entry)), '最好 ' + raceClock(bestTime(entry))].filter(Boolean).join(' · ')),
      element('p', sourceText(entry)));
    const parent = all.get(sourceName(entry));
    if (parent) li.append(...compareParameters(entry, parent));
    const details = element('details');
    details.append(element('summary', '当时训练参数'), parameters(entry));
    li.append(details);
    if (sourceName(entry) && !parent) li.append(element('small', '更早的任务记录不在本机。'));
    if (parent && seen.has(parent.name)) li.append(element('small', '来源记录出现循环，追溯到此结束。'));
    chain.push(li);
  }
  list.replaceChildren(...chain);
  if (!dialog.open) dialog.showModal();
}

const elapsed = job => job.monitor?.pace?.elapsedSeconds ?? job.trainingElapsedSeconds ?? job.sessionSeconds;
function progressOf(job) {
  if (job.trainingSeconds) return [elapsed(job) ?? 0, job.trainingSeconds, '小时'];
  const races = raceTarget(job);
  if (races) {
    const sinceCheckpoint = Math.max(0, (job.completedRaces ?? 0) - (job.sealedRaces ?? 0));
    const current = job.checkpointRaces > 0 ? sinceCheckpoint : job.automatic ? job.segmentProgress ?? sinceCheckpoint : job.completedRaces ?? 0;
    return [current, races, '局'];
  }
  if (job.fixedInterval > 0) return [Math.max(0, (job.progress ?? 0) - (job.sealedSteps ?? 0)), job.fixedInterval, '步'];
  return [job.automatic ? job.segmentProgress ?? 0 : job.progress ?? 0, job.steps, '步'];
}

export function currentCard(job, all, { analyze, lineage, inspect, taskAction, canPause }) {
  const article = element('article', '', 'job-card task-card');
  article.dataset.job = job.name;
  const top = element('header', '', 'task-card-head');
  const art = element('div', '', 'task-art');
  art.append(thumbnail(job, false), thumbnail(job, true));
  const identity = element('div', '', 'task-identity');
  const title = element('h3', job.modelLabel ?? job.name);
  title.tabIndex = -1;
  const badge = element('span', stateLabel[job.status] ?? job.status, 'task-state');
  badge.dataset.state = job.status;
  title.append(badge);
  identity.append(title);
  const [current, target, unit] = progressOf(job);
  const pct = target ? Math.min(100, Math.round(100 * current / target)) : null;
  const meta = element('div', '', 'task-meta');
  meta.append(element('span', job.workerId || job.worker || (job.remote ? '远程训练机' : '本机')),
    element('span', '第 ' + shown(job.monitor?.stage) + ' 步'), element('span', '训练 ' + hours(elapsed(job)) + (job.trainingSeconds ? ' / ' + hours(job.trainingSeconds) : '')));
  if (job.slotOccupied && job.allocation) {
    meta.append(element('span', job.allocation.cpuSlots.length + ' 逻辑核 · ' + (job.device === 'cuda' ? 'CUDA' : 'CPU')));
  }
  if (pct != null) {
    const meter = element('progress');
    meter.max = 100; meter.value = pct;
    meter.setAttribute('aria-label', '计划进度');
    const detail = unit === '小时' ? hours(current) + ' / ' + hours(target) : shown(current) + ' / ' + shown(target) + ' ' + unit;
    const label = element('span', '计划进度 ', 'task-plan');
    label.title = detail;
    label.append(meter, document.createTextNode(' ' + pct + '% · ' + detail));
    meta.append(label);
  }
  const nextSeal = job.status === 'pausing' ? '正在等待当前学习批次封存'
    : job.automatic && job.targetRaces || job.checkpointRaces ? '本段还剩 ' + Math.max(0, target - current) + ' 局封存'
    : job.trainingSeconds ? '到时完成当前学习批次并封存' : job.targetRaces ? '下一次封存 · 完成当前学习批次'
    : job.fixedInterval ? '本段还剩 ' + Math.max(0, target - current) + ' 步封存' : '训练结束或停止时封存';
  identity.append(meta, element('small', job.queuePosition ? '队列第 ' + job.queuePosition + ' 项 · ' + job.queueWait : nextSeal));
  const controls = element('div', '', 'actions task-controls');
  controls.append(action('成绩分析', () => analyze(job.name)));
  const queued = job.status === 'queued' && !job.remote;
  if (queued || canPause(job)) {
    const stop = action(queued ? '取消排队' : '封存后停止', async () => {
      stop.disabled = true;
      try { await taskAction(job.name, queued ? 'cancel' : 'pause'); } finally { stop.disabled = false; }
    });
    if (!queued) stop.title = '在下次封存后停止，可从历史任务继续';
    controls.append(stop);
  }
  top.append(art, identity, controls);
  const parent = all.get(sourceName(job));
  article.append(top, performancePanel(job, parent));
  const pace = job.monitor?.pace ?? {};
  const race = bestTime(job) ?? (finished(job.monitor?.last) ? job.monitor.last.timeMs : null);
  const data = element('dl', '', 'task-pace');
  const countdown = metric('下一场', '—');
  if (Number.isFinite(pace.nextRaceAt)) countdown.lastElementChild.dataset.until = pace.nextRaceAt;
  if (Number.isFinite(pace.updatedAt)) {
    countdown.dataset.updatedAt = pace.updatedAt;
    countdown.title = '上次进度更新 ' + dateLabel(pace.updatedAt);
  } else countdown.firstElementChild.textContent = '下一场 · 未写入';
  data.append(metric('模拟速度', shown(pace.speedup, '×')), metric('累计驾驶', hours(pace.drivenHours == null ? null : pace.drivenHours * 3600)),
    metric('模拟圈数', race > 0 && Number.isFinite(pace.speedup) ? Math.round(60000 * pace.speedup / race) + ' 局/分' : '—'), countdown);
  const details = element('details', '', 'task-details');
  const lines = element('dl', '', 'task-param-list');
  lines.append(metric('开始', dateLabel(started(job))), metric('司机', job.monitor?.driverReady ? '已就绪' : job.monitor?.driverReady === false ? '未生成' : '未记录'),
    metric('种子', job.seed ?? '—'), metric('起点', sourceText(job)));
  if (sourceName(job)) {
    const parentInfo = [sourceName(job)];
    if (parent) parentInfo.push(stateLabel[parent.status] ?? '已结束', dateLabel(started(parent)), '最好 ' + raceClock(bestTime(parent)),
      '已练 ' + hours(elapsed(parent)) + (parent.trainingSeconds ? ' / ' + hours(parent.trainingSeconds) : ''));
    lines.append(metric('上一代', parentInfo.join(' · ')));
  }
  const awareness = job.monitor?.finishAware;
  lines.append(metric('终点信息', awareness == null ? '终点信息未记录' : awareness ? '终点信息已启用' : '旧观测 · 无终点信息'));
  const config = element('details');
  config.className = 'task-config';
  config.append(element('summary', '训练参数'), parameters(job));
  details.append(element('summary', '任务详情'), element('p', '任务编号 · ' + job.name), data, lines, config,
    action('查看任务档案', () => inspect(job)), action('继承链', () => lineage(job.name)), ...modelDownloads(job));
  article.append(details);
  return article;
}

export function historyTable(list, rows, actions) {
  if (!rows.length) {
    list.replaceChildren(element('p', '暂无符合条件的历史任务。', 'desk-empty'));
    return;
  }
  const scroll = element('div', '', 'table-wrap task-history-wrap');
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', '历史任务列表');
  const table = element('table', '', 'task-history-table');
  table.setAttribute('aria-label', '历史任务');
  const header = table.createTHead().insertRow();
  const columns = ['模型', '地图 / 车型', '状态', '最佳完赛', '最近测跑', '创建时间', '操作'];
  for (const name of columns) header.append(Object.assign(element('th', name), { scope: 'col' }));
  const body = table.createTBody();
  const previous = list.querySelector('details[open]')?.dataset.historyId;
  const selected = list.contains(document.activeElement) && document.activeElement.closest('tr')?.dataset.job;
  const activeControl = document.activeElement.textContent;
  for (const job of rows) {
    const row = body.insertRow();
    row.dataset.job = job.name;
    row.title = job.name;
    row.insertCell().append(element('strong', job.modelLabel ?? job.name));
    const route = row.insertCell();
    route.append(thumbnail(job, false), element('small', kartTitle(job)));
    const state = element('span', stateLabel[job.status] ?? '已结束', 'task-state');
    state.dataset.state = job.status;
    row.insertCell().append(state);
    row.insertCell().append(element('strong', raceClock(bestTime(job)), 'history-best'));
    row.insertCell().textContent = resultTime(job.monitor?.last);
    row.insertCell().textContent = dateLabel(started(job));
    const details = element('details', '', 'task-menu');
    details.name = 'history-actions';
    details.dataset.historyId = job.name;
    details.open = previous === job.name;
    const summary = element('summary', '更多操作');
    summary.setAttribute('aria-label', job.name + ' 的操作');
    const menu = element('div', '', 'task-menu-items');
    menu.append(element('strong', job.name));
    const resume = actions.canResume(job);
    const primary = resume ? action('接着练', () => actions.inspect(job, true)) : action('查看成绩', () => actions.analyze(job.name));
    primary.className = 'history-primary';
    primary.dataset.action = resume ? 'resume' : 'results';
    menu.append(action('成绩分析', () => actions.analyze(job.name)), action('继承链', () => actions.lineage(job.name)), ...modelDownloads(job));
    if (job.liveGeneration && job.versionReady !== false) menu.append(action('实机跑（3D）', () => actions.live(job)));
    if (job.status) menu.append(action('查看任务详情', () => actions.inspect(job)));
    if (job.groupBlocking) menu.append(action('跳过该种子', () => actions.taskAction(job.name, 'cancel')));
    menu.append(action('单局记录', () => actions.records(job.name)));
    details.append(summary, menu);
    details.addEventListener('keydown', event => {
      if (event.key === 'Escape' && details.open) {
        event.preventDefault();
        details.open = false;
        summary.focus();
      }
    });
    row.insertCell().append(primary, details);
    [...row.cells].forEach((cell, i) => { cell.dataset.label = columns[i]; });
  }
  scroll.append(table);
  list.replaceChildren(scroll);
  if (selected) {
    const row = [...body.rows].find(item => item.dataset.job === selected);
    [...(row?.querySelectorAll('button,a,summary') ?? [])].find(item => item.textContent === activeControl)?.focus({ preventScroll: true });
  }
}
