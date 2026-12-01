import { clock, get, post, raceClock, request } from './shared.mjs';
import { initializeWorkbench, summarizeEpisodes } from './workbench.mjs';
import { currentSelection, selectionReady, selectionTitle, selectRace, updateTrackStats } from './race-selection.mjs';
import { defaults, schema, validateSettings } from '../web-sim/training-settings.mjs';
import { parameterHelp } from './parameter-help.mjs';
import { setupCustomTraining } from './custom-training.mjs';
import { page } from './pages.mjs';

const form = get('training');
const submit = form.querySelector('[type="submit"]');
const active = new Set(['running', 'pausing', 'evaluating']);
const labels = {
  queued: '待领取', running: '训练中', pausing: '等待封存', evaluating: '评估中',
  complete: '已完成', paused: '已暂停', failed: '失败',
};
let selectedTask;
let selectedTaskStatus;
let selectedRuns = '';
let selectedId;
let taskListKey = '';
let workerKey = '';
let loadedSelection = '';
let submitting = false;
let refreshVersion = 0;
const parameterFields = new Map();
const rewardLabels = { progress: '进度', time: '耗时', crash: '碰撞', finish: '完赛', stall: '停滞',
  drift: '漂移', nitro: '氮气加速', instant: '瞬时加速' };

function appendRaceRow(row, selection, summary, time) {
  const photo = document.createElement('img');
  photo.alt = '';
  photo.loading = 'lazy';
  photo.src = '/api/track/photo?track=' + encodeURIComponent(selection.track);
  photo.addEventListener('error', () => { photo.hidden = true; });
  const label = document.createElement('strong');
  label.textContent = selectionTitle(selection);
  const details = document.createElement('small');
  details.textContent = summary;
  const info = document.createElement('div');
  info.append(label, details);
  row.append(photo, info);
  if (Number.isFinite(time)) {
    const score = document.createElement('strong');
    score.className = 'result-time';
    score.textContent = raceClock(time);
    row.append(score);
  }
}

function renderStages(jobs) {
  const list = get('current-stage');
  const relevant = jobs.filter(job => active.has(job.status));
  const rows = relevant.length ? relevant : jobs.slice(0, 8);
  const signature = JSON.stringify(rows.map(job => [job.name, job.status, job.progress, job.completedRaces, job.bestEpisode, job.episodes.at(-1)]));
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren(...rows.map(job => {
    const row = document.createElement('li');
    const last = job.episodes.at(-1);
    appendRaceRow(row, job, [labels[job.status], job.targetRaces || job.checkpointRaces
      ? job.completedRaces + ' 局' : job.progress + ' 步', '最近 ' + clock(last?.timeMs),
      '最快 ' + clock(job.bestEpisode?.timeMs)].join(' · '));
    return row;
  }));
  if (!rows.length) list.append(Object.assign(document.createElement('li'), { textContent: '暂无训练进度。' }));
}

function configureForm() {
  const groups = new Map();
  for (const group of ['训练环境', '驾驶协议', '预算与评估', 'PPO', '奖励']) {
    const section = document.createElement('details');
    const summary = document.createElement('summary');
    const grid = document.createElement('div');
    grid.className = 'settings-grid';
    summary.textContent = group;
    section.append(summary, grid);
    groups.set(group, grid);
    get('training-settings').append(section);
  }
  for (const [key, rule] of Object.entries(schema)) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.name = key;
    label.append(rule.label, input);
    if (typeof rule.default === 'boolean') {
      input.type = 'checkbox';
      label.className = 'check';
    } else if (!Array.isArray(rule.default)) {
      input.type = 'number';
      Object.assign(input, { min: rule.min, max: rule.max, step: 'any', required: true });
    }
    if (parameterHelp[key] || rule.hint) {
      const hint = document.createElement('small');
      hint.id = 'help-' + key;
      hint.textContent = [parameterHelp[key], rule.hint].filter(Boolean).join(' ');
      input.setAttribute('aria-describedby', hint.id);
      label.append(hint);
      label.classList.add('wide');
    }
    parameterFields.set(key, input);
    if (!['trainingCruises', 'speedTicks'].includes(key)) groups.get(rule.group).append(label);
  }
  setSettings(defaults);
  const syncSteps = requested => {
    const rollout = requested ?? parameterFields.get('nSteps').valueAsNumber;
    if (!Number.isInteger(rollout) || rollout < schema.nSteps.min || rollout > schema.nSteps.max) return;
    for (const name of ['steps', 'checkpointInterval']) {
      const input = form.elements[name];
      input.min = rollout;
      input.step = rollout;
      input.max = Math.floor(1_000_000 / rollout) * rollout;
      input.dispatchEvent(new Event('input'));
    }
  };
  parameterFields.get('nSteps').addEventListener('input', () => syncSteps());
  return { syncSteps, rewards: groups.get('奖励') };
}

function readSettings() {
  return Object.fromEntries([...parameterFields].map(([key, input]) => [key, input.type === 'checkbox' ? input.checked
    : input.type === 'number' ? input.valueAsNumber : input.value.split(/[,，]/).map(v => Number(v.trim() || NaN))]));
}

function configureModes(rewards, align) {
  const mode = get('parameter-mode');
  const simple = get('player-options');
  const professionalRewards = rewards.parentNode;
  const editor = get('custom-training');
  const customOption = mode.querySelector('[value=custom]');
  const show = () => {
    const fixed = page === 'training-fixed';
    customOption.hidden = customOption.disabled = fixed;
    if (fixed && mode.value === 'custom') mode.value = 'simple';
    simple.hidden = mode.value !== 'simple';
    editor.hidden = mode.value !== 'custom';
    (simple.hidden ? professionalRewards : simple).append(rewards);
    for (const part of form.querySelectorAll('[data-pro]')) {
      part.hidden = mode.value !== 'pro' || part.hasAttribute('data-manual-field') && fixed;
      for (const input of part.querySelectorAll('input')) input.disabled = part.hidden;
    }
    for (const input of rewards.querySelectorAll('input')) input.disabled = mode.value === 'custom';
    align(mode.value);
  };
  mode.addEventListener('change', show);
  addEventListener('ppkdc-page', show);
  show();
}

function configureBudget() {
  const unit = get('budget-unit');
  const budget = [
    ['race-budget', 'races', 'race-value', ' 局', false],
    ['step-budget', 'steps', 'steps-value', ' 步', false],
    ['fixed-races', 'checkpointRaces', 'checkpoint-races-value', ' 局', true],
    ['fixed-interval', 'checkpointInterval', 'checkpoint-steps-value', ' 步', true],
  ];
  function show() {
    const fixed = page === 'training-fixed';
    for (const [id, field, value, suffix, automatic] of budget) {
      const input = form.elements[field];
      get(id).hidden = input.disabled = fixed !== automatic || (unit.value === 'races') !== (suffix === ' 局');
      get(value).value = Number(input.value).toLocaleString('zh-CN') + suffix;
      input.setAttribute('aria-valuetext', get(value).value);
    }
  }
  for (const [, name] of budget) form.elements[name].addEventListener('input', show);
  unit.addEventListener('change', show);
  addEventListener('ppkdc-page', show);
  show();
}

function setSettings(settings) {
  for (const [key, input] of parameterFields) {
    if (input.type === 'checkbox') input.checked = settings[key];
    else input.value = Array.isArray(settings[key]) ? settings[key].join(', ') : settings[key];
  }
}

function plot(episodes) {
  const canvas = get('training-chart');
  const ctx = canvas.getContext('2d');
  const finished = episodes.filter(row => row.outcome === 'finished');
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  const bounds = { left: 80, right: width - 30, top: 20, bottom: height - 38 };
  ctx.font = '15px system-ui';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = '#2e4258';
  ctx.fillStyle = '#a1b2c6';
  if (!finished.length) {
    ctx.fillText('首场有效评估完成后显示用时', bounds.left, height / 2);
    return;
  }
  const first = episodes[0].steps;
  const last = Math.max(first + 1, episodes.at(-1).steps);
  const min = Math.min(...finished.map(row => row.timeMs)) - 250;
  const max = Math.max(...finished.map(row => row.timeMs)) + 250;
  const x = step => bounds.left + (step - first) / (last - first) * (bounds.right - bounds.left);
  const y = time => bounds.bottom - (time - min) / (max - min) * (bounds.bottom - bounds.top);
  for (let i = 0; i <= 3; i += 1) {
    const value = min + (max - min) * i / 3;
    ctx.beginPath();
    ctx.moveTo(bounds.left, y(value));
    ctx.lineTo(bounds.right, y(value));
    ctx.stroke();
    ctx.fillText((value / 1000).toFixed(1) + ' s', 12, y(value));
  }
  ctx.fillText(String(first) + ' 步', bounds.left, height - 14);
  ctx.textAlign = 'right';
  ctx.fillText(String(last) + ' 步', bounds.right, height - 14);
  ctx.textAlign = 'left';
  ctx.strokeStyle = '#72c4ff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  let best = Infinity;
  for (const [index, row] of finished.entries()) {
    if (!index) ctx.moveTo(x(row.steps), y(row.timeMs));
    else ctx.lineTo(x(row.steps), y(best));
    best = Math.min(best, row.timeMs);
    ctx.lineTo(x(row.steps), y(best));
  }
  ctx.stroke();
  for (const row of episodes) {
    ctx.fillStyle = row.outcome !== 'finished' ? '#ffaca6' : row.crashes ? '#ffcb73' : '#84b2df';
    ctx.beginPath();
    ctx.arc(x(row.steps), row.outcome === 'finished' ? y(row.timeMs) : bounds.bottom, 4, 0, Math.PI * 2);
    ctx.fill();
  }
}

function showJob(job) {
  const fixed = job?.fixedInterval || job?.checkpointRaces;
  const raceBudget = job?.targetRaces || job?.checkpointRaces;
  const completedRaceJob = job?.status === 'complete' && job.targetRaces > 0;
  if (selectedTask !== job?.name || (completedRaceJob && selectedTaskStatus !== job.status)) {
    get('resume-rate').value = job?.learningRate ?? 0.0003;
    get('append-steps').value = job?.imported && !fixed && !raceBudget && job.progress >= job.steps &&
      job.steps + job.settings.nSteps <= job.settings.groupStepBudget ? job.settings.nSteps : 0;
    get('append-races').value = (completedRaceJob || job?.imported) &&
      job.targetRaces && job.completedRaces >= job.targetRaces ? 1 : 0;
  }
  selectedTask = job?.name;
  selectedTaskStatus = job?.status;
  const progress = !job ? '' : raceBudget ? (fixed ? '已跑 ' + job.completedRaces : job.completedRaces + ' / ' + job.targetRaces) +
    ' 局 · 已保存 ' + job.sealedRaces + ' 局'
    : fixed
    ? '已跑 ' + job.progress + ' 步 · 已保存至第 ' + job.sealedSteps + ' 步'
    : job.progress + ' / ' + job.steps + ' 步';
  const limit = ({ 'step-budget': ' · 达到步数上限，可追加训练步数继续',
    'time-budget': ' · 达到时长预算' })[job?.stopReason] ?? '';
  const status = job ? labels[job.status] + ' · ' + progress + limit : '暂无任务';
  if (get('job-status').textContent !== status) get('job-status').textContent = status;
  get('progress').hidden = Boolean(fixed);
  get('progress').value = !job ? 0 : job.targetRaces ? job.completedRaces / job.targetRaces : job.progress / job.steps;
  get('step-rate').textContent = Number.isFinite(job?.stepsPerSecond) ? job.stepsPerSecond.toFixed(1) + ' 步/秒' : '—';
  get('session-time').textContent = Number.isFinite(job?.sessionSeconds) ? job.sessionSeconds.toFixed(1) + ' 秒' : '—';
  get('pause').disabled = job?.status !== 'running' || job.remote;
  get('continue').disabled = !job?.recoverable || job.versionReady === false ||
    (!['paused', 'failed'].includes(job.status) && !completedRaceJob) || job.policyMode !== 'full';
  get('resume-rate').disabled = get('continue').disabled || Boolean(fixed);
  get('append-steps').disabled = get('continue').disabled || Boolean(fixed || job?.autoRaceBudget);
  get('append-steps').closest('label').hidden = Boolean(job?.autoRaceBudget);
  get('append-races-control').hidden = !job?.targetRaces;
  get('append-races').disabled = get('continue').disabled || !job?.targetRaces;
  get('append-steps').step = job?.settings?.nSteps ?? 256;
  get('error').hidden = !job?.error;
  get('error').textContent = job?.error ?? '';
  get('training-log').hidden = !job || job.remote;
  if (job && !job.remote) get('training-log').href = '/api/training/' + encodeURIComponent(job.name) + '/log';
  const model = get('export-checkpoint-model');
  model.hidden = !job?.recoverable || job.remote;
  if (!model.hidden) {
    model.href = '/api/models/' + encodeURIComponent(job.name);
    model.textContent = '导出可续训模型 · ' + (raceBudget ? '已保存 ' + job.sealedRaces + ' 局' : '第 ' + job.sealedSteps + ' 步');
  }
  const recent = job?.episodes.at(-1);
  const samples = job?.episodes ?? [];
  const statistics = summarizeEpisodes(samples);
  get('job-finishes').textContent = samples.length ? statistics.completed + ' / ' + samples.length : '—';
  get('job-best').textContent = clock(statistics.best);
  get('chart-task').textContent = job ? job.name + ' · 最近 ' + samples.length + ' 场采样' : '';
  get('episodes').textContent = recent ? '最近一场 ' + clock(recent.timeMs) + ' · ' +
    (recent.outcome === 'finished' ? '完赛' : '未完赛') + ' · 碰撞 ' + recent.crashes : '等待首场数据';
  const breakdown = recent?.rewardComponents;
  get('reward-report').hidden = !breakdown;
  get('reward-breakdown').replaceChildren(...Object.entries(breakdown ?? {}).map(([key, value]) => {
    const item = document.createElement('div');
    const term = document.createElement('dt');
    const score = document.createElement('dd');
    term.textContent = rewardLabels[key] ?? key;
    score.textContent = (value > 0 ? '+' : '') + value.toFixed(2);
    item.append(term, score);
    return item;
  }));
  get('job-parameters').textContent = job ? [
    selectionTitle({ track: job.track, kart: job.kart }),
    '学习率 ' + (job.learningRate ?? '—'), '种子 ' + (job.seed ?? '—'),
    job.policyMode === 'full' ? '全控' : '调速', job.cores + ' 核',
    job.qualification ? '20 场模型评估和 20 场规则基线' : job.targetRaces ? '无额外赛后评估' : '常规评估',
    job.resume ? '来源模型 ' + job.resume : '从零开始',
  ].join(' · ') : '';
  get('change-log').textContent = [...(job?.changes ?? []).map(change =>
    new Date(change.time).toLocaleString() + ' · ' + (change.continued ? '继续原任务' : '创建任务') +
    ' · 学习率 ' + change.learningRate + (Number.isInteger(change.step) ? ' · 累计第 ' + change.step + ' 步生效' : '')),
    ...(job?.periodic ?? []).slice(-8).map(row => `${row.steps} 步阶段评估 · ${row.outcome} · ${clock(row.timeMs)} · 碰撞 ${row.crashes}`),
    ...(job?.demonstration ? [`按键模仿 ${job.demonstration.frames} 帧 · ${job.demonstration.epochs} 轮`] : []),
    ...(job?.settings ? Object.entries(job.settings).map(([key, value]) => `${schema[key]?.label ?? key} ${value}`) : []),
    ...(job?.stopReason && job.stopReason !== 'target' ? [`结束原因 ${({ 'early-stop': '阶段成绩未改善',
      'time-budget': '达到时长预算', 'step-budget': '达到步数上限' })[job.stopReason] ?? job.stopReason}`] : []),
  ].join('\n');
  plot(job?.episodes ?? []);
}

function showTasks(jobs, workers, remoteEnabled) {
  const select = get('task-list');
  const key = jobs.map(job => job.name + ' ' + job.status).join(',');
  if (key !== taskListKey) {
    taskListKey = key;
    select.replaceChildren(...jobs.map(job => new Option(
      labels[job.status] + ' · ' + job.name + ' · ' + job.cores + ' 核', job.name,
    )));
  }
  const choice = jobs.find(job => job.name === selectedId) ?? jobs.find(job => active.has(job.status)) ?? jobs[0];
  if (choice) select.value = choice.name;
  select.disabled = !jobs.length;
  showJob(choice);
  const busy = jobs.some(job => !job.remote && active.has(job.status));
  const online = workers.filter(worker => worker.online);
  const used = online.filter(worker => worker.busy).length + Number(busy);
  get('worker-state').textContent = used ? '训练中' : '已连接';
  const field = form.elements.workerId;
  field.closest('label').hidden = !remoteEnabled;
  const signature = JSON.stringify(workers.map(({ id, display, online, busy }) => [id, display, online, busy]));
  if (signature !== workerKey) {
    workerKey = signature;
    const selection = field.value;
    field.replaceChildren(new Option('本机', ''), ...online.map(worker =>
      new Option(worker.display + ' · ' + (worker.busy ? '占用' : '空闲'), worker.id)));
    if (online.some(worker => worker.id === selection)) field.value = selection;
    get('worker-list').replaceChildren(...workers.map(worker => {
      const row = document.createElement('li');
      row.textContent = worker.display + ' · ' + (worker.online ? worker.busy ? '运行中' : '空闲' : '已离线');
      return row;
    }));
  }
  submit.disabled = !field.disabled && field.value ? Boolean(online.find(worker => worker.id === field.value)?.busy) : busy;
}

function showRuns(runs, champion, champions = {}) {
  get('champion').textContent = champion ? raceClock(champion.medianMs) : '待资格评估';
  get('champion-fastest').textContent = raceClock(champion?.fastestMs);
  get('champion-note').textContent = champion
    ? champion.completed + ' / ' + champion.total + ' 完赛 · 碰撞 ' + champion.crashes + ' · 同控制协议'
    : '20 场留出测试 · 完赛率、用时和碰撞共同判定';
  const baseline = runs.find(run => run.name === champion?.name)?.baselineSummary.medianMs;
  const gap = get('champion-gap');
  const delta = Number.isFinite(baseline) && champion ? champion.medianMs - baseline : null;
  gap.textContent = Number.isFinite(delta) ? (delta > 0 ? '+' : '') + clock(delta) : '—';
  gap.dataset.faster = String(delta < 0);
  get('champion-baseline').textContent = Number.isFinite(baseline) ? '规则基线 ' + clock(baseline) : '留出评估中位用时';
  const key = runs.map(run => run.name + String(run.hasPolicy) + String(run.hasKeys)).join(',') + JSON.stringify(champions);
  if (key === selectedRuns) return;
  selectedRuns = key;
  const source = form.elements.resume;
  const selection = source.value;
  source.replaceChildren(new Option('从零训练', ''));
  for (const run of runs.filter(run => run.hasPolicy && run.config?.policyMode === 'full')) {
    const option = new Option(run.name, run.name);
    option.dataset.mode = run.config?.policyMode ?? 'speed';
    option.dataset.settings = JSON.stringify(run.config?.settings ?? {});
    source.add(option);
  }
  source.value = runs.some(run => run.name === selection && run.hasPolicy) ? selection : '';
  const rows = runs.map(run => {
    const row = document.createElement('tr');
    const result = run.candidateSummary;
    for (const value of [
      run.name + (run.name === champions[run.protocol]?.name ? ' · 协议冠军' : ''), run.steps, run.config?.learningRate ?? '—',
      run.config?.policyMode === 'full' ? '全控' : '调速', '网页仿真',
      result.completed + ' / ' + result.total, clock(run.baselineSummary.medianMs),
      clock(result.medianMs), result.crashes,
    ]) row.insertCell().textContent = value;
    const actions = row.insertCell();
    if (run.hasPolicy) {
      const live = document.createElement('button');
      live.type = 'button';
      live.textContent = '实机跑（3D）';
      live.setAttribute('aria-label', '实机跑（3D） ' + run.name);
      live.addEventListener('click', () => {
        location.hash = 'live';
        const { track, kart } = run.config ?? {};
        dispatchEvent(new CustomEvent('ppkdc-live-model', { detail: { ...currentSelection(),
          ...(track && { track }), ...(kart && { kart }), name: run.name } }));
      });
      actions.append(live);
    }
    const games = document.createElement('button');
    games.textContent = '单局记录';
    games.addEventListener('click', () => dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: run.name })));
    actions.append(games);
    const outcomes = result.outcomes ?? {};
    const sections = run.slowerSections ?? [];
    const score = run.candidate.find(race => race.timeMs === result.fastestMs) ?? run.candidate.at(-1);
    if (result.completed < result.total || sections.length || score?.telemetry) {
      const review = document.createElement('details');
      const reviewTitle = document.createElement('summary');
      reviewTitle.textContent = '失败与较慢赛段';
      review.append(reviewTitle);
      const failures = document.createElement('small');
      failures.textContent = `未完赛 ${result.total - result.completed} · 超时 ${outcomes.timeout ?? 0} · 停滞 ${outcomes.stalled ?? 0}`;
      review.append(failures);
      if (score?.telemetry) {
        const telemetry = document.createElement('small');
        telemetry.textContent = `有效漂移 ${clock(score.telemetry.driftMs)} · 氮气 ${clock(score.telemetry.nitroMs)} · 瞬时加速 ${score.telemetry.instantStarts} 次`;
        review.append(document.createElement('br'), telemetry);
      }
      for (const section of sections) {
        const line = document.createElement('small');
        line.textContent = `第 ${section.lap} 圈路段 ${section.section} 慢 ${clock(section.medianDeltaMs)} · ${section.pairedRaces} 组配对`;
        review.append(document.createElement('br'), line);
      }
      actions.append(review);
    }
    const download = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '下载';
    download.append(summary);
    for (const [file, label] of [
      ['evaluation.json', '评估数据'],
      ...(run.hasPolicy ? [['policy.zip', '训练档'], ['policy.onnx', 'ONNX 模型'], ['policy.json', '推理参数']] : []),
      ...(run.hasKeys ? [['keys.json', '导出全部评估按键']] : []),
    ]) {
      const link = document.createElement('a');
      link.href = '/api/runs/' + encodeURIComponent(run.name) + '/' + file;
      link.download = run.name + '-' + file;
      link.textContent = label;
      download.append(link);
    }
    actions.append(download);
    return row;
  });
  get('results-table').hidden = !rows.length;
  get('empty').hidden = Boolean(rows.length);
  get('results-table').querySelector('tbody').replaceChildren(...rows);
}

export function initializeTraining() {
  const { syncSteps, rewards } = configureForm();
  const custom = setupCustomTraining(key => {
    const input = parameterFields.get(key) ?? form.elements[key];
    return input.type === 'checkbox' ? input.checked : input.valueAsNumber;
  }, ({ settings }) => validateSettings({ ...readSettings(), ...settings }), syncSteps);
  addEventListener('ppkdc-page', event => {
    const fixed = event.detail === 'training-fixed';
    if (!fixed && event.detail !== 'training-manual') return;
    get('training-heading').textContent = fixed ? '固参自动训练' : '手动调参训练';
    for (const field of form.querySelectorAll('[data-manual-field]')) {
      field.hidden = fixed;
      field.querySelector('input').disabled = fixed;
    }
    form.elements.workerId.disabled = fixed;
    submit.textContent = fixed ? '开始持续训练' : '派发后台训练';
    void refresh();
  });
  const theme = get('theme-mode');
  theme.value = localStorage.getItem('ppkdc-theme') ?? 'dark';
  const setTheme = () => { document.documentElement.dataset.theme = theme.value; localStorage.setItem('ppkdc-theme', theme.value); };
  setTheme();
  theme.addEventListener('change', setTheme);
  get('demo-preset').addEventListener('click', () => {
    form.elements.resume.value = '';
    setSettings({ ...defaults, engineGrade: 9, fullTicks: 1, instant: true, startBoost: true, nitroInventory: true,
      demoEpochs: 3, driftReward: 0.08, nitroReward: 0.1, instantReward: 0.1 });
    syncSteps();
    get('form-message').textContent = '已载入参考预设。漂移和加速奖励可在奖励组调整。';
  });
  const showWorkbench = initializeWorkbench((name, continueTraining) => {
    selectedId = name;
    location.hash = 'job-heading';
    get('task-list').focus({ preventScroll: true });
    void refresh().then(() => {
      if (continueTraining) get(get('append-races').disabled ? 'append-steps' : 'append-races').focus({ preventScroll: true });
    });
  }, async name => {
    try {
      await post('/api/training/' + encodeURIComponent(name) + '/pause', {});
      get('form-message').textContent = '已请求在下一次 PPO 更新后暂停。';
    } catch (error) {
      get('form-message').textContent = error.message;
    }
    await refresh();
  });
  async function refresh() {
    const version = ++refreshVersion;
    const query = new URLSearchParams(currentSelection()).toString();
    if (loadedSelection !== query) {
      submit.disabled = true;
      selectedRuns = null;
      form.elements.resume.value = '';
      showRuns([], null);
    }
    try {
      const { jobs, runs, archiveRuns, champion, champions, workers, host, migrationHeld, remoteEnabled, trackStats, bestRaces } =
        await (await request('/api/status?' + query)).json();
      if (version !== refreshVersion) return;
      loadedSelection = query;
      updateTrackStats(trackStats ?? {});
      const records = bestRaces ?? [];
      get('all-best').textContent = records.length ? '按游戏版本、赛道、圈数和赛制比较完赛。' : '暂无有效完赛成绩。';
      const standings = get('all-best-records');
      const signature = JSON.stringify(records);
      if (standings.dataset.signature !== signature) {
        standings.dataset.signature = signature;
        standings.replaceChildren(...records.map(record => {
          const row = document.createElement('li');
          appendRaceRow(row, record, (record.laps ? record.laps + ' 圈' : '圈数未记录') +
            (record.raceMode === 'timed-practice' ? ' · 独立计时' : '') +
            (record.gameRevision ? ' · ' + record.gameRevision.slice(0, 8) : '') + ' · ' +
            (record.source ?? record.run ?? '本机记录'), record.time);
          if (record.recordId) {
            const games = document.createElement('button');
            games.type = 'button';
            games.textContent = '查看该局';
            games.addEventListener('click', () => dispatchEvent(new CustomEvent('ppkdc-record-run', {
              detail: { run: record.run ?? '', id: record.recordId },
            })));
            row.append(games);
          }
          return row;
        }));
      }
      renderStages(jobs);
      showTasks(jobs, workers ?? [], remoteEnabled);
      dispatchEvent(new CustomEvent('ppkdc-archive-status', { detail: { jobs, archiveRuns: archiveRuns ?? [] } }));
      showRuns(runs, champion, champions);
      showWorkbench(jobs, runs, champion, selectedTask, archiveRuns ?? []);
      get('migration-hold').hidden = !migrationHeld;
      submit.disabled ||= submitting || migrationHeld || !selectionReady();
      if (migrationHeld) {
        get('continue').disabled = true;
        get('resume-rate').disabled = true;
        get('append-steps').disabled = true;
        get('append-races').disabled = true;
      }
      get('host-resources').textContent = host
        ? '主机 ' + host.cpus + ' 逻辑核 · 可用内存 ' + (host.freeBytes / 2 ** 30).toFixed(1) + ' / ' +
          (host.memoryBytes / 2 ** 30).toFixed(1) + ' GiB' : '';
    } catch (error) {
      if (version === refreshVersion) get('form-message').textContent = error.message;
    }
  }
  get('activate-migration').addEventListener('click', async () => {
    const button = get('activate-migration');
    button.disabled = true;
    try {
      await post('/api/migration/activate', {});
      await refresh();
    } catch (error) {
      get('migration-status').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submitting = true;
    submit.disabled = true;
    const fields = form.elements;
    try {
      const settings = readSettings();
      const fixed = page === 'training-fixed';
      const byRace = get('budget-unit').value === 'races';
      const customParameters = get('parameter-mode').value === 'custom' ? custom.profile() : undefined;
      if (!customParameters) validateSettings(settings);
      const seeds = !fixed && get('parameter-mode').value === 'pro' && fields.seeds.value.trim()
        ? fields.seeds.value.split(/[,，]/).map(v => Number(v.trim() || NaN)) : [];
      const { name } = await post('/api/training', {
        ...(!byRace ? { steps: fixed ? settings.nSteps : fields.steps.valueAsNumber,
          fixedInterval: fixed ? fields.checkpointInterval.valueAsNumber : 0 } : fixed
          ? { checkpointRaces: fields.checkpointRaces.valueAsNumber } : { targetRaces: fields.races.valueAsNumber }),
        seed: fields.seed.valueAsNumber, customParameters,
        learningRate: fields.learningRate.valueAsNumber, resume: fields.resume.value,
        cores: fields.cores.valueAsNumber, qualification: !fixed && fields.qualification.checked,
        workerId: fixed ? '' : fields.workerId.value, policyMode: 'full', settings, seeds,
        ...currentSelection(),
      });
      selectedId = name;
      get('form-message').textContent = '任务已派发。';
    } catch (error) {
      get('form-message').textContent = error.message;
    } finally {
      submitting = false;
      await refresh();
    }
  });
  get('task-list').addEventListener('change', event => {
    selectedId = event.target.value;
    void refresh();
  });
  get('model-import').addEventListener('change', async event => {
    const input = event.target;
    const file = input.files[0];
    if (!file) return;
    const message = get('model-transfer-status');
    message.textContent = '正在校验模型和恢复状态。';
    try {
      const response = await request('/api/models', {
        method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file,
      });
      const result = await response.json();
      selectedId = result.name;
      location.hash = result.fixedInterval || result.checkpointRaces ? 'training-fixed' : 'training-manual';
      message.textContent = '已导入 ' + result.name + (result.targetRaces || result.checkpointRaces
        ? ' · 已保存 ' + result.completedRaces + ' 局。' : ' · 从第 ' + result.steps + ' 步继续。');
      await selectRace(result);
      await refresh();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      input.value = '';
    }
  });
  form.elements.workerId.addEventListener('change', () => void refresh());
  form.elements.resume.addEventListener('change', event => {
    const option = event.target.selectedOptions[0];
    const mode = option?.dataset.mode;
    if (mode) {
      setSettings({ ...defaults, ...JSON.parse(option.dataset.settings ?? '{}'), demoEpochs: 0 });
      syncSteps();
    }
  });
  for (const [id, action] of [['pause', 'pause'], ['continue', 'resume']]) {
    get(id).addEventListener('click', async () => {
      get(id).disabled = true;
      try {
        await post('/api/training/' + encodeURIComponent(selectedTask) + '/' + action, action === 'pause' ? {}
          : get('resume-rate').disabled ? {}
            : { learningRate: get('resume-rate').valueAsNumber,
              appendSteps: get('append-steps').disabled ? 0 : get('append-steps').valueAsNumber || 0,
              appendRaces: get('append-races').disabled ? 0 : get('append-races').valueAsNumber || 0 });
        if (action === 'resume') get('append-steps').value = get('append-races').value = 0;
        get('form-message').textContent = action === 'pause' ? '已请求在下一次 PPO 更新后暂停。' : '从检查点恢复中。';
      } catch (error) {
        get('form-message').textContent = error.message;
      }
      await refresh();
    });
  }
  async function poll() {
    await refresh();
    setTimeout(poll, 1500);
  }
  void poll();
  addEventListener('ppkdc-archive-changed', () => void refresh());
  configureModes(rewards, mode => mode === 'custom' ? custom.align() : syncSteps());
  configureBudget();
  return refresh;
}
