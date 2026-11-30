import { clock, get, raceClock } from './shared.mjs';
import { currentSelection, personalTime, selectionTitle } from './race-selection.mjs';
import { loadKeyRun, playPolicy } from './race-view.mjs';

const running = new Set(['queued', 'running', 'pausing', 'evaluating']);
const stateText = {
  queued: '待领取', running: '训练中', pausing: '封存中', evaluating: '评估中',
  complete: '已完成', paused: '已暂停', failed: '失败',
};
const integer = new Intl.NumberFormat('zh-CN');
const stepCount = value => integer.format(value ?? 0);
const finished = results => results.filter(row => row.outcome === 'finished' && Number.isFinite(row.timeMs));

export function summarizeEpisodes(episodes) {
  const valid = finished(episodes);
  const lastTen = finished(episodes.slice(-10)).map(row => row.timeMs).sort((a, b) => a - b);
  const middle = Math.floor(lastTen.length / 2);
  const median = lastTen.length === 0 ? null : lastTen.length % 2 ? lastTen[middle] : (lastTen[middle - 1] + lastTen[middle]) / 2;
  return { completed: valid.length, best: valid.length ? Math.min(...valid.map(row => row.timeMs)) : null, median };
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function displayTaskName(name) {
  const trial = /^llm-([a-f0-9]{32})-(control|candidate)$/i.exec(name);
  return trial ? `LLM ${trial[2] === 'control' ? '对照组' : '候选组'} · ${trial[1].slice(0, 8)}` : name;
}

function drawEvaluation(canvas, run, color, windowSize, offset) {
  const ctx = canvas.getContext('2d');
  const full = run.candidate;
  const count = Math.max(2, Math.ceil(full.length * windowSize));
  const start = Math.max(0, full.length - count - offset);
  const candidate = full.slice(start, start + count);
  const results = finished(candidate).map(row => row.timeMs);
  const baseline = run.baselineSummary.medianMs;
  const personal = personalTime();
  if (Number.isFinite(baseline)) results.push(baseline);
  if (Number.isFinite(personal)) results.push(personal);
  if (!results.length) return;
  const min = Math.min(...results) - 500;
  const max = Math.max(...results) + 500;
  const bounds = { left: 45, right: canvas.width - 16, top: 14, bottom: canvas.height - 25 };
  const x = i => bounds.left + (bounds.right - bounds.left) * (i + 0.5) / Math.max(1, candidate.length);
  const y = ms => bounds.bottom - (ms - min) * (bounds.bottom - bounds.top) / (max - min);
  ctx.font = '11px system-ui';
  const colors = getComputedStyle(document.documentElement);
  ctx.fillStyle = colors.getPropertyValue('--muted').trim();
  for (const part of [0, 0.5, 1]) {
    const time = min + (max - min) * part;
    ctx.strokeStyle = colors.getPropertyValue('--border').trim();
    ctx.beginPath();
    ctx.moveTo(bounds.left, y(time));
    ctx.lineTo(bounds.right, y(time));
    ctx.stroke();
    ctx.fillText((time / 1000).toFixed(1), 7, y(time) + 3.5);
  }
  if (Number.isFinite(baseline)) {
    ctx.strokeStyle = '#a2acc1';
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(bounds.left, y(baseline));
    ctx.lineTo(bounds.right, y(baseline));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (Number.isFinite(personal)) {
    ctx.strokeStyle = '#e97175';
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(bounds.left, y(personal)); ctx.lineTo(bounds.right, y(personal)); ctx.stroke();
    ctx.setLineDash([]);
  }
  const speedLabel = (row, fallback) => Number.isFinite(row?.steps) ? stepCount(row.steps) + ' 步' : Number.isFinite(row?.cruise) ? row.cruise + ' km/h' : fallback;
  ctx.textAlign = 'left';
  ctx.fillText(speedLabel(candidate[0], '第 1 场'), bounds.left, canvas.height - 6);
  if (candidate.length > 1) {
    ctx.textAlign = 'right';
    ctx.fillText(speedLabel(candidate.at(-1), '第 ' + candidate.length + ' 场'), bounds.right, canvas.height - 6);
  }
  for (const [i, result] of candidate.entries()) {
    if (result.outcome !== 'finished' || !Number.isFinite(result.timeMs)) {
      ctx.fillStyle = '#ffaa92';
      ctx.fillRect(x(i) - 2, bounds.bottom - 3, 4, 4);
      continue;
    }
    ctx.fillStyle = result.crashes ? '#ffbe75' : color;
    ctx.beginPath();
    ctx.arc(x(i), y(result.timeMs), 3.3, 0, Math.PI * 2);
    ctx.fill();
  }
  for (const [index, lineColor] of [[0, colors.getPropertyValue('--gold').trim()], [1, colors.getPropertyValue('--muted').trim()]]) {
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = index === 0 ? 2 : 1;
    ctx.beginPath();
    let started = false;
    for (const [i] of candidate.entries()) {
      const history = full.slice(0, start + i + 1);
      const stat = summarizeEpisodes(history)[index === 0 ? 'best' : 'median'];
      if (!Number.isFinite(stat) || stat < min || stat > max) continue;
      if (!started) ctx.moveTo(x(i), y(stat));
      else ctx.lineTo(x(i), y(stat));
      started = true;
    }
    ctx.stroke();
  }
  return { candidate, start };
}

function evaluationCard(run, champion, index, windowSize, offset, drag) {
  const card = element('article', undefined, 'evaluation-card');
  const winner = run.name === champion?.name;
  if (winner) card.dataset.champion = '';
  const header = element('div', undefined, 'evaluation-card-top');
  if (run.active) card.dataset.active = '';
  const label = element('span', winner ? '稳定冠军' : run.active ? '训练中' : run.training ? '训练采样' : '赛程评估', 'evaluation-label');
  const median = element('strong', raceClock(run.candidateSummary.fastestMs));
  header.append(label, median);
  const title = element('h3', run.title ?? displayTaskName(run.name));
  title.title = run.name;
  const { completed, total, crashes } = run.candidateSummary;
  const meta = element('p', `${completed} / ${total} 完赛 · 碰撞 ${crashes} · ${stepCount(run.steps)} 步`);
  const target = personalTime();
  if (Number.isFinite(target) && run.candidateSummary.fastestMs !== null) {
    meta.append(' · 比个人记录 ' + ((run.candidateSummary.fastestMs - target) / 1000).toFixed(3) + ' 秒');
  }
  const plot = element('canvas');
  plot.width = 330;
  plot.height = 116;
  plot.setAttribute('aria-label', run.name + ' 的各场有效完赛与规则基线对照');
  const info = drawEvaluation(plot, run, ['#70bdeb', '#66cfad', '#a8b4ff'][index % 3], windowSize, offset);
  const readout = element('small', '横轴 · ' + (run.training ? '训练步数' : '留出场次'), 'plot-readout');
  if (info) {
    plot.addEventListener('pointermove', event => {
      const x = (event.clientX - plot.getBoundingClientRect().left) / plot.getBoundingClientRect().width * plot.width;
      const at = Math.floor((x - 45) / (plot.width - 61) * info.candidate.length);
      const sample = info.candidate[at];
      if (sample) readout.textContent = `第 ${info.start + at + 1} 场 · ${sample.outcome === 'finished' ? raceClock(sample.timeMs) : '未完赛'} · 碰撞 ${sample.crashes}`;
    });
    plot.addEventListener('pointerdown', event => {
      if (windowSize === 1) return;
      plot.setPointerCapture(event.pointerId);
      plot.addEventListener('pointerup', end => drag(Math.round((end.clientX - event.clientX) / plot.clientWidth * info.candidate.length)), { once: true });
    });
    plot.addEventListener('dblclick', () => drag(0, true));
  }
  const identity = element('div', undefined, 'evaluation-identity');
  identity.append(header, title, meta);
  const chart = element('div', undefined, 'evaluation-plot');
  chart.append(plot, readout);
  card.append(identity, chart);
  return card;
}

export function initializeWorkbench(onSelect, onPause) {
  const filters = [...document.querySelectorAll('[data-job-filter]')];
  let filter = 'all';
  let jobs = [];
  let evaluations;
  let runs = [];
  let champion;
  let selected;
  let evaluationKey;
  let taskKey;
  let windowSize = 1;
  let offset = 0;
  let expanded = false;
  const panel = get('evaluation-cards');

  function renderCharts() {
    const here = currentSelection();
    const current = jobs.filter(job => job.track === here.track && job.kart === here.kart);
    const promoted = runs.find(run => run.name === champion?.name);
    const stored = new Map(runs.map(run => [run.name, run]));
    const cards = current.filter(job => job.episodes?.length && (filter === 'all' || (filter === 'active') === running.has(job.status)))
      .map(job => ({ name: job.name, active: running.has(job.status), training: true, steps: job.progress, candidate: job.episodes,
        title: selectionTitle(job) + ' · ' + displayTaskName(job.name),
        baselineSummary: stored.get(job.name)?.baselineSummary ?? {}, candidateSummary: {
          total: job.episodes.length, completed: summarizeEpisodes(job.episodes).completed, fastestMs: summarizeEpisodes(job.episodes).best,
          crashes: job.episodes.reduce((sum, row) => sum + row.crashes, 0),
        } }));
    if (filter !== 'active') cards.push(...[promoted, ...runs.filter(run => run !== promoted)].filter(run => run && !cards.some(card => card.name === run.name)));
    const more = get('chart-more');
    more.hidden = panel.hidden || cards.length <= 2;
    more.textContent = expanded ? '收起曲线' : '更多曲线';
    more.setAttribute('aria-expanded', String(expanded && !more.hidden));
    const shown = expanded ? cards : cards.slice(0, 2);
    const key = JSON.stringify([shown, personalTime(), windowSize, offset, document.documentElement.dataset.theme]);
    if (key === evaluationKey) return;
    evaluationKey = key;
    get('evaluation-empty').hidden = Boolean(shown.length) || panel.hidden;
    panel.replaceChildren(...shown.map((run, index) => evaluationCard(run, champion, index, windowSize, offset, (shift, reset) => {
      offset = reset ? 0 : Math.max(0, Math.min(run.candidate.length - 2, offset + shift));
      if (reset) windowSize = 1;
      renderCharts();
    })));
  }

  function renderTasks() {
    const table = get('task-overview');
    const visible = jobs.filter(job => filter === 'all' || (filter === 'active') === running.has(job.status));
    get('job-count').textContent = `${visible.length} / ${jobs.length} 个任务`;
    get('task-overview-empty').hidden = Boolean(visible.length);
    get('task-overview-empty').textContent = filter === 'active' ? '当前没有运行中的任务。' : '此视图暂无训练任务。';
    table.hidden = !visible.length;
    const models = visible.map(job => ({ job, stats: summarizeEpisodes(job.episodes ?? []), evaluation: evaluations?.get(job.name) }));
    const key = JSON.stringify(models.map(({ job, stats, evaluation }) => [job.name, job.status, job.progress, job.steps,
      job.stepsPerSecond, job.episodes.at(-1), stats, evaluation?.candidateSummary.fastestMs, evaluation?.hasKeys, job.name === selected]));
    if (key === taskKey) return;
    taskKey = key;
    const rows = models.map(({ job, stats, evaluation }) => {
      const row = document.createElement('tr');
      if (job.name === selected) row.dataset.selected = '';
      const last = job.episodes.at(-1);
      const title = element('strong', displayTaskName(job.name), 'task-name');
      title.title = job.name;
      const from = job.resume ? '从 ' + job.resume : '从零开始';
      row.insertCell().append(title, element('small', selectionTitle(job), 'task-source'));
      row.insertCell().append(element('span', from), element('small', `${job.policyMode === 'full' ? '全控' : '规则调速'} · 种子 ${job.seed} · ${job.cores} 核`),
        element('small', `学习率 ${job.learningRate} · ${job.settings?.engineGrade ?? 5} 级引擎`));
      const state = element('span', stateText[job.status] ?? job.status, 'task-state');
      state.dataset.state = job.status;
      const phase = row.insertCell();
      phase.append(state);
      if (Number.isFinite(job.stepsPerSecond)) phase.append(element('small', job.stepsPerSecond.toFixed(1) + ' 步/秒'));
      const meter = element('progress');
      meter.max = Math.max(1, job.steps);
      meter.value = job.progress;
      meter.setAttribute('aria-label', job.name + ' 的封存进度');
      phase.append(element('small', `${stepCount(job.progress)} / ${stepCount(job.steps)}`), meter);
      const best = row.insertCell();
      best.append(element('span', clock(stats.best ?? evaluation?.candidateSummary.fastestMs)));
      if (stats.best === null && Number.isFinite(evaluation?.candidateSummary.fastestMs)) best.append(element('small', '完整赛程评估'));
      else if (job.episodes.length) best.append(element('small', `完赛 ${stats.completed}/${job.episodes.length}`));
      const recentTen = row.insertCell();
      recentTen.append(element('span', clock(stats.median)));
      if (job.episodes.length) recentTen.append(element('small', `完赛 ${finished(job.episodes.slice(-10)).length}/${Math.min(10, job.episodes.length)}`));
      const recent = row.insertCell();
      recent.append(element('span', last?.outcome === 'finished' ? clock(last.timeMs) : last ? '未完赛' : '—'));
      if (last) recent.append(element('small', '碰撞 ' + last.crashes));
      if (last?.telemetry) recent.append(element('small', `漂移 ${clock(last.telemetry.driftMs)} · 氮气 ${clock(last.telemetry.nitroMs)}`));
      const select = element('button', '详情');
      select.type = 'button';
      select.setAttribute('aria-label', '查看任务 ' + job.name);
      select.addEventListener('click', () => onSelect(job.name));
      const actions = row.insertCell();
      actions.append(select);
      if (job.status === 'running' && !job.remote) {
        const pause = element('button', '暂停');
        pause.type = 'button';
        pause.addEventListener('click', async () => { pause.disabled = true; await onPause(job.name); pause.disabled = false; });
        actions.append(pause);
      } else if (job.recoverable && ['paused', 'failed'].includes(job.status)) {
        const resume = element('button', '接着练');
        resume.type = 'button';
        resume.addEventListener('click', () => onSelect(job.name, true));
        actions.append(resume);
      }
      if (evaluation?.hasPolicy) {
        const replay = element('button', '回放');
        replay.type = 'button';
        replay.addEventListener('click', () => {
          const run = evaluation.hasKeys ? loadKeyRun : playPolicy;
          if (run) void run(job.name);
          get('track-heading').scrollIntoView({ block: 'start' });
        });
        actions.append(replay);
      }
      return row;
    });
    table.tBodies[0].replaceChildren(...rows);
  }

  for (const button of filters) button.addEventListener('click', () => {
    filter = button.dataset.jobFilter;
    for (const item of filters) item.setAttribute('aria-pressed', String(item === button));
    renderTasks();
    renderCharts();
  });
  get('toggle-curves').addEventListener('click', event => {
    panel.hidden = !panel.hidden;
    event.target.setAttribute('aria-pressed', String(!panel.hidden));
    evaluationKey = undefined;
    renderCharts();
  });
  get('chart-more').addEventListener('click', () => { expanded = !expanded; renderCharts(); });
  for (const [id, scale] of [['chart-in', .67], ['chart-out', 1.5], ['chart-reset', null]]) {
    get(id).addEventListener('click', () => {
      windowSize = scale ? Math.max(.1, Math.min(1, windowSize * scale)) : 1;
      if (!scale || windowSize === 1) offset = 0;
      renderCharts();
    });
  }

  return (currentJobs, currentRuns, currentChampion, selection) => {
    jobs = currentJobs;
    runs = currentRuns;
    champion = currentChampion;
    evaluations = new Map(runs.map(run => [run.name, run]));
    selected = selection;
    const current = jobs.filter(job => running.has(job.status));
    get('activity-heading').textContent = current.length ? `本机 ${current.length} 个活动任务` : '本机训练槽空闲';
    get('activity-message').textContent = current.length
      ? current.map(job => `${stateText[job.status]} · ${job.name}`).join(' / ')
      : `${jobs.length} 条训练记录 · ${runs.length} 份赛程评估`;
    renderTasks();

    renderCharts();
  };
}
