import { clock, get, raceClock } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';
import { page } from './pages.mjs';

const running = new Set(['queued', 'running', 'pausing', 'evaluating']);
const stateText = {
  queued: '待领取', running: '训练中', pausing: '封存中', evaluating: '评估中',
  complete: '已完成', paused: '已暂停', failed: '失败',
};
const integer = new Intl.NumberFormat('zh-CN');
const stepCount = value => integer.format(value ?? 0);
const finished = results => results.filter(row => row.outcome === 'finished' && Number.isFinite(row.timeMs));

export function automaticProgress(job) {
  const byRace = job.targetRaces > 0;
  const unit = byRace ? ' 局' : ' 步';
  const target = byRace ? job.targetRaces : job.steps;
  const current = job.segmentProgress ?? 0;
  const total = byRace ? job.completedRaces : job.progress;
  return { target, current, text: `已保存 ${stepCount(job.completedSegments)} 段 · 当前段 ${stepCount(current)} / ${stepCount(target)}${unit} · 累计 ${stepCount(total)}${unit}` };
}

export function canPauseTraining(job) {
  return !job?.remote && (job?.status === 'running' || job?.automatic && job.status === 'evaluating');
}

export function requiresNewTraining(job) {
  return job?.automatic && ['step-budget', 'time-budget'].includes(job.stopReason);
}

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
  if (Number.isFinite(baseline)) results.push(baseline);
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

export function initializeWorkbench(onSelect, onPause, onAnalyze) {
  const trackFilter = get('data-track');
  const kartFilter = get('data-kart');
  const matches = job => (page !== 'training-history' || !running.has(job.status)) &&
    (!trackFilter.value || (job.track ?? 'village_R01') === trackFilter.value) &&
    (!kartFilter.value || String(job.kart ?? 373) === kartFilter.value);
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
    const current = jobs.filter(matches);
    const promoted = runs.find(run => run.name === champion?.name);
    const stored = new Map(runs.map(run => [run.name, run]));
    const cards = current.filter(job => job.episodes?.length)
      .map(job => ({ name: job.name, active: running.has(job.status), training: true, steps: job.progress, candidate: job.episodes,
        title: selectionTitle(job) + ' · ' + displayTaskName(job.name),
        baselineSummary: stored.get(job.name)?.baselineSummary ?? {}, candidateSummary: {
          total: job.episodes.length, completed: summarizeEpisodes(job.episodes).completed, fastestMs: summarizeEpisodes(job.episodes).best,
          crashes: job.episodes.reduce((sum, row) => sum + row.crashes, 0),
        } }));
    cards.push(...[promoted, ...runs.filter(run => run !== promoted)].filter(run => run &&
      matches({ ...run.config, status: jobs.find(job => job.name === run.name)?.status }) && !cards.some(card => card.name === run.name)));
    const championIndex = cards.findIndex(card => card.name === champion?.name);
    if (championIndex > 0) cards.unshift(cards.splice(championIndex, 1)[0]);
    const more = get('chart-more');
    more.hidden = panel.hidden || cards.length <= 2;
    more.textContent = expanded ? '收起曲线' : '更多曲线';
    more.setAttribute('aria-expanded', String(expanded && !more.hidden));
    const shown = expanded ? cards : cards.slice(0, 2);
    const key = JSON.stringify([shown, windowSize, offset, document.documentElement.dataset.theme]);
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
    const visible = jobs.filter(matches);
    const count = page === 'training-history' ? jobs.filter(job => !running.has(job.status)).length : jobs.length;
    get('job-count').textContent = `${visible.length} / ${count} 个任务`;
    get('task-overview-empty').hidden = Boolean(visible.length);
    get('task-overview-empty').textContent = '暂无符合条件的训练任务。';
    table.hidden = !visible.length;
    const models = visible.map(job => ({ job, stats: summarizeEpisodes(job.episodes ?? []), evaluation: evaluations?.get(job.name) }));
    const key = JSON.stringify(models.map(({ job, stats, evaluation }) => [job.name, job.status, job.progress, job.steps,
      job.targetRaces, job.completedRaces, job.sealedRaces, job.automatic, job.completedSegments, job.segmentProgress,
      job.fixedInterval, job.checkpointRaces, job.recoverable, job.versionReady,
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
      const identity = element('div', undefined, 'task-row-identity');
      const info = element('div');
      const photo = element('img', undefined, 'task-row-photo');
      photo.alt = '';
      photo.loading = 'lazy';
      photo.src = '/api/track/photo?track=' + encodeURIComponent(job.track ?? 'village_R01');
      photo.onerror = () => { photo.hidden = true; };
      info.append(title, element('small', selectionTitle(job), 'task-source'));
      identity.append(photo, info);
      row.insertCell().append(identity);
      row.insertCell().append(element('span', from), element('small', `${job.policyMode === 'full' ? '全控' : '规则调速'} · 种子 ${job.seed} · ${job.cores} 核`),
        element('small', `学习率 ${job.learningRate} · ${job.settings?.engineGrade ?? 5} 级引擎`));
      const state = element('span', stateText[job.status] ?? job.status, 'task-state');
      state.dataset.state = job.status;
      const phase = row.insertCell();
      phase.append(state);
      if (Number.isFinite(job.stepsPerSecond)) phase.append(element('small', job.stepsPerSecond.toFixed(1) + ' 步/秒'));
      const segment = job.automatic ? automaticProgress(job) : null;
      const meter = element('progress');
      meter.max = Math.max(1, segment?.target ?? (job.targetRaces || job.steps));
      meter.value = segment?.current ?? (job.targetRaces ? job.completedRaces : job.progress);
      meter.setAttribute('aria-label', job.name + (segment ? ' 的当前段进度' : ' 的训练进度'));
      if (segment) phase.append(element('small', segment.text));
      else if (job.checkpointRaces || job.targetRaces) {
        phase.append(element('small', stepCount(job.completedRaces) + (job.targetRaces ? ' / ' + stepCount(job.targetRaces) : '') +
          ' 局 · 已存 ' + stepCount(job.sealedRaces) + ' 局'));
      } else if (job.fixedInterval) phase.append(element('small', `已跑 ${stepCount(job.progress)} 步 · 已存 ${stepCount(job.sealedSteps)} 步`));
      else phase.append(element('small', `${stepCount(job.progress)} / ${stepCount(job.steps)} 步`));
      if (segment || !job.checkpointRaces && !job.fixedInterval) phase.append(meter);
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
      select.addEventListener('click', () => onSelect(job));
      const actions = row.insertCell();
      actions.append(select);
      const analyze = element('button', '成绩分析');
      analyze.type = 'button';
      analyze.addEventListener('click', () => onAnalyze(job.name));
      actions.append(analyze);
      if (canPauseTraining(job)) {
        const pause = element('button', '暂停');
        pause.type = 'button';
        pause.addEventListener('click', async () => { pause.disabled = true; await onPause(job.name); pause.disabled = false; });
        actions.append(pause);
      } else if (job.recoverable && job.versionReady !== false && job.policyMode === 'full' && !requiresNewTraining(job) &&
        (['paused', 'failed'].includes(job.status) || !job.automatic && job.status === 'complete' && job.targetRaces > 0)) {
        const resume = element('button', '接着练');
        resume.type = 'button';
        resume.addEventListener('click', () => onSelect(job, true));
        actions.append(resume);
      }
      const games = element('button', '单局');
      games.type = 'button';
      games.onclick = () => dispatchEvent(new CustomEvent('ppkdc-archive-model', { detail: job.name }));
      actions.append(games);
      return row;
    });
    table.tBodies[0].replaceChildren(...rows);
  }

  for (const filter of [trackFilter, kartFilter]) filter.addEventListener('change', () => { renderTasks(); renderCharts(); });
  addEventListener('ppkdc-page', () => {
    get('monitor-heading').textContent = page === 'training-history' ? '历史任务' : '训练进度';
    get('monitor-subtitle').textContent = page === 'training-history'
      ? '从已暂停、完成或失败的任务中查看成绩、回放和续训入口。' : '单场成绩 · 近 10 场中位 · 历史最快';
    evaluationKey = undefined;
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

  return (currentJobs, currentRuns, currentChampion, selection, archiveRuns) => {
    jobs = currentJobs;
    runs = currentRuns;
    champion = currentChampion;
    evaluations = new Map(runs.map(run => [run.name, run]));
    selected = selection;
    for (const [filter, key, placeholder] of [[trackFilter, 'track', '全部地图'], [kartFilter, 'kart', '全部车型']]) {
      const values = [...new Set([...jobs, ...archiveRuns].map(job => job[key]))].filter(id => id != null);
      const signature = values.join(',');
      if (filter.dataset.values === signature) continue;
      filter.dataset.values = signature;
      const value = filter.value;
      filter.replaceChildren(new Option(placeholder, ''), ...values.map(id =>
        new Option(selectionTitle({ [key]: id }).split(' / ')[key === 'track' ? 0 : 1] ?? id, id)));
      filter.value = values.some(id => String(id) === value) ? value : '';
    }
    renderTasks();

    renderCharts();
  };
}
export const courseTitle = course => ({ formal: '正式发车对照', foundation: '基础完赛', refinement: '圈速精修' })[course?.phase ?? course];
