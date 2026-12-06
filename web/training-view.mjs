import { clock, get, post, raceClock, request } from './shared.mjs';
import { automaticProgress, canPauseTraining, summarizeEpisodes } from './workbench.mjs';
import { currentSelection, kartFor, matchesInstalledRace, selectionReady, selectionTitle, selectRace, updateTrackStats } from './race-selection.mjs';
import { applySettingOverrides, archivedSettings, contract, defaults, schema, validateSettings } from '../web-sim/training-settings.mjs';
import { parameterHelp } from './parameter-help.mjs';
import { parameterGroup, parameterRow } from './parameter-card.mjs';
import { setupCustomTraining } from './custom-training.mjs';
import { focusLaunchField, launchFieldIssue, seedList } from './training-validation.mjs';
import { page } from './pages.mjs';
import { activeTraining, initializeTrainingDesk } from './training-desk.mjs';
import { paintKart } from './resource-gallery.mjs';
import { chooseModel, modelCard } from './selection-gallery.mjs';

const form = get('training');
const submit = form.querySelector('[type="submit"]');
const active = new Set(['starting', 'running', 'pausing', 'evaluating']);
const runsAutomatically = job => Boolean(job?.automatic || job?.fixedInterval || job?.checkpointRaces);
const labels = {
  queued: '排队中', starting: '启动中', running: '训练中', pausing: '等待封存', evaluating: '评估中',
  complete: '已完成', paused: '已暂停', failed: '失败', cancelled: '已取消',
};
let selectedTask;
let selectedJob;
let selectedId;
let taskListKey = '';
let workerKey = '';
let loadedSelection = '';
let submitting = false;
let localLaunchReady = false;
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

function configureForm() {
  for (const label of form.querySelectorAll('.standard-fields > label')) parameterRow(label);
  parameterRow(get('resume-rate-card'), '控制每次学习时调整跑法的幅度。');
  parameterRow(get('resume-hours-card'), '从最快模型开一轮新训练，填写本次实际训练时长。');
  parameterRow(get('append-races-control'), '从最快模型开一轮新训练，填写本次练习局数。');
  const groups = new Map();
  for (const section of form.querySelectorAll('[data-settings-group]')) {
    const custom = document.createElement('div');
    custom.className = 'custom-fields';
    section.append(custom);
    groups.set(section.dataset.settingsGroup, { section, standard: section.querySelector('.standard-fields'), custom });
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
      Object.assign(input, { min: rule.min, max: rule.max, step: rule.step ? 'any' : 1, required: true });
    }
    parameterFields.set(key, input);
    const group = parameterGroup(key, rule);
    if (group !== '预算与评估' && !['trainingCruises', 'speedTicks'].includes(key)) {
      groups.get(group).standard.append(label);
      parameterRow(label, [parameterHelp[key], rule.hint].filter(Boolean).join(' '));
    }
  }
  setSettings(defaults);
  const instant = parameterFields.get('instant');
  const multiHead = parameterFields.get('multiHeadActions');
  instant.addEventListener('change', () => { if (!instant.checked) multiHead.checked = false; });
  multiHead.addEventListener('change', () => { if (multiHead.checked) instant.checked = true; });
  return groups;
}

function readSettings() {
  return Object.fromEntries([...parameterFields].map(([key, input]) => [key, input.type === 'checkbox' ? input.checked
    : input.type === 'number' ? input.valueAsNumber : input.value.split(/[,，]/).map(v => Number(v.trim() || NaN))]));
}

function configureModes(groups) {
  const mode = get('parameter-mode');
  const editor = get('custom-training');
  let previousMode;
  const rewards = get('player-options');
  get('reward-count').textContent = groups.get('奖励').standard.childElementCount + ' 项';
  const show = () => {
    if (previousMode !== mode.value) rewards.open = mode.value !== 'simple';
    previousMode = mode.value;
    const customMode = mode.value === 'custom';
    editor.hidden = !customMode;
    get('demo-preset').hidden = mode.value !== 'pro';
    for (const [group, { section, standard, custom }] of groups) {
      const basic = group === '基础参数';
      standard.hidden = !basic && (customMode || (mode.value === 'simple' && group !== '奖励') || !standard.childElementCount);
      custom.hidden = !customMode || !custom.childElementCount;
      section.hidden = standard.hidden && custom.hidden;
      if (!basic) {
        for (const input of standard.querySelectorAll('input, select')) input.disabled = standard.hidden;
      }
      for (const input of custom.querySelectorAll('input')) input.disabled = custom.hidden;
    }
  };
  mode.addEventListener('change', show);
  editor.addEventListener('custom-fields-changed', show);
  show();
}

function configureBudget(custom) {
  const unit = get('budget-unit');
  const environments = parameterFields.get('environments');
  const { course, focusSection, flyingStart, races, hours } = form.elements;
  let previousSingleCar;
  function show() {
    const byRace = unit.value === 'races';
    const customMode = get('parameter-mode').value === 'custom';
    const customDemo = customMode ? custom.value('demoEpochs') : undefined;
    const singleCar = byRace || (customDemo ?? parameterFields.get('demoEpochs').valueAsNumber) > 0;
    const customCars = get('training-basic').querySelector('[data-key="environments"]');
    get('race-budget').hidden = races.disabled = !byRace;
    get('hour-budget').hidden = hours.disabled = byRace;
    if (singleCar && previousSingleCar === false) environments.dataset.hourly = environments.value;
    if (!singleCar && previousSingleCar !== false) environments.value = environments.dataset.hourly || '16';
    if (singleCar) environments.value = 1;
    environments.disabled = singleCar;
    previousSingleCar = singleCar;
    if (customCars) {
      customCars.hidden = singleCar;
      for (const input of customCars.querySelectorAll('input')) input.disabled = !customMode || singleCar;
    }
    environments.closest('.parameter-row').hidden = customMode && !singleCar && Boolean(customCars);
    get('drill-section').hidden = focusSection.disabled = course.value !== 'drill';
    get('drill-flying').hidden = flyingStart.disabled = course.value !== 'drill';
  }
  form.addEventListener('input', show);
  form.addEventListener('change', show);
  get('custom-training').addEventListener('custom-fields-changed', show);
  form.addEventListener('settings-loaded', show);
  show();
}

function setSettings(settings) {
  for (const [key, input] of parameterFields) {
    if (input.type === 'checkbox') input.checked = settings[key];
    else input.value = Array.isArray(settings[key]) ? settings[key].join(', ') : settings[key];
  }
  form.dispatchEvent(new Event('settings-loaded'));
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
  const first = 1;
  const last = Math.max(2, episodes.length);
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
  ctx.fillText(String(first) + ' 场', bounds.left, height - 14);
  ctx.textAlign = 'right';
  ctx.fillText(String(last) + ' 场', bounds.right, height - 14);
  ctx.textAlign = 'left';
  ctx.strokeStyle = '#72c4ff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  let best = Infinity;
  for (const [index, row] of finished.entries()) {
    if (!index) ctx.moveTo(x(episodes.indexOf(row) + 1), y(row.timeMs));
    else ctx.lineTo(x(episodes.indexOf(row) + 1), y(best));
    best = Math.min(best, row.timeMs);
    ctx.lineTo(x(episodes.indexOf(row) + 1), y(best));
  }
  ctx.stroke();
  for (const row of episodes) {
    ctx.fillStyle = row.outcome !== 'finished' ? '#ffaca6' : row.crashes ? '#ffcb73' : '#84b2df';
    ctx.beginPath();
    ctx.arc(x(episodes.indexOf(row) + 1), row.outcome === 'finished' ? y(row.timeMs) : bounds.bottom, 4, 0, Math.PI * 2);
    ctx.fill();
  }
}

function showJob(job) {
  const fixed = runsAutomatically(job);
  const segment = job?.automatic || job?.trainingSeconds ? automaticProgress(job) : null;
  const raceBudget = job?.targetRaces || job?.checkpointRaces;
  if (selectedTask !== job?.name) {
    get('resume-rate').value = job?.learningRate ?? 0.0003;
    get('resume-hours').value = job?.trainingSeconds ? Number((job.trainingSeconds / 3600).toFixed(2)) : 1;
    get('append-races').value = job?.targetRaces || job?.checkpointRaces || 10;
  }
  selectedTask = job?.name;
  selectedJob = job;
  get('job-heading').closest('.job-panel').toggleAttribute('data-selected', Boolean(job));
  get('job-analysis').disabled = !job;
  const progress = segment?.text ?? (!job ? '' : raceBudget ? (fixed ? '已跑 ' + job.completedRaces : job.completedRaces + ' / ' + job.targetRaces) +
    ' 局 · 已保存 ' + job.sealedRaces + ' 局'
    : fixed
    ? '已跑 ' + job.progress + ' 步 · 已保存至第 ' + job.sealedSteps + ' 步'
    : job.progress + ' / ' + job.steps + ' 步');
  const limit = ({ 'step-budget': ' · 达到原任务的步数上限', 'time-budget': ' · 达到训练时长' })[job?.stopReason] ?? '';
  const status = job ? (labels[job.status] ?? '已归档') + ' · ' + progress + limit : '暂无任务';
  if (get('job-status').textContent !== status) get('job-status').textContent = status;
  const meter = get('progress');
  meter.hidden = fixed && !segment;
  const ratio = segment ? segment.current / segment.target
    : !job ? 0 : job.targetRaces ? job.completedRaces / job.targetRaces : job.progress / job.steps;
  meter.value = Number.isFinite(ratio) ? ratio : 0;
  get('step-rate').textContent = Number.isFinite(job?.stepsPerSecond) ? job.stepsPerSecond.toFixed(1) + ' 步/秒' : '—';
  get('session-time').textContent = Number.isFinite(job?.sessionSeconds) ? job.sessionSeconds.toFixed(1) + ' 秒' : '—';
  get('pause').disabled = !canPauseTraining(job);
  const legacyImport = job?.imported && job.recoverable && !job.hasPolicy;
  get('continue').textContent = legacyImport ? '从导入检查点继续' : '从最佳成绩接着练';
  get('continue').disabled = !localLaunchReady || (!job?.hasPolicy && !legacyImport) || job.versionReady === false ||
    job.slotOccupied || !['paused', 'failed', 'complete', 'cancelled'].includes(job.status) || job.policyMode !== 'full';
  get('resume-rate-card').hidden = Boolean(legacyImport);
  get('resume-rate').disabled = get('continue').disabled || Boolean(legacyImport);
  get('resume-hours-card').hidden = !job || Boolean(raceBudget || legacyImport);
  get('resume-hours').disabled = get('continue').disabled || Boolean(raceBudget || legacyImport);
  get('append-races-control').hidden = !raceBudget || Boolean(legacyImport);
  get('append-races').disabled = get('continue').disabled || !raceBudget || Boolean(legacyImport);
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
  const recent = job?.episodes?.at(-1);
  const samples = job?.episodes ?? [];
  const statistics = summarizeEpisodes(samples);
  get('job-finishes').textContent = samples.length ? statistics.completed + ' / ' + samples.length : '—';
  get('job-best').textContent = raceClock(job?.monitor?.best?.timeMs ?? job?.fastest?.timeMs ?? job?.publication?.fastest?.timeMs);
  get('chart-task').textContent = job ? job.name + ' · 最近 ' + (job.monitor?.recent?.length ?? 0) + ' 场正式计时' : '';
  const files = get('task-files');
  const generation = job?.monitor?.best?.generation ?? job?.publication?.latest;
  const available = job?.monitor?.driverReady;
  const signature = JSON.stringify([job?.name, generation, available, job?.hasPolicy, job?.hasKeys]);
  if (files.dataset.signature !== signature) {
    files.dataset.signature = signature;
    files.replaceChildren();
    if (job && !job.remote && (generation || job.hasPolicy)) {
      const entries = [['evaluation.json', '评估数据']];
      if (job.hasPolicy) entries.push(['policy.zip', '训练档']);
      if (available) entries.push(['policy.onnx', 'ONNX 模型'], ['policy.json', '推理参数']);
      if (job.hasKeys) entries.push(['keys.json', '评估按键']);
      for (const [file, label] of entries) {
        const link = document.createElement('a');
        link.textContent = label;
        link.download = job.name + '-' + file;
        link.href = '/api/runs/' + encodeURIComponent(job.name) + '/' + file +
          (generation && file !== 'keys.json' ? '?generation=' + encodeURIComponent(generation) : '');
        files.append(link);
      }
    }
  }
  get('episodes').textContent = recent ? '最近一场 ' + clock(recent.timeMs) + ' · ' +
    ({ finished: '完赛', 'drill-clear': '通过目标赛段' }[recent.outcome] ?? '未完赛') + ' · 碰撞 ' + recent.crashes : '等待首场数据';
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
    job.policyMode === 'full' ? '全控' : '调速', job.cores + ' 核', fixed ? '固参自动' : '手动调参',
    job.fastestOnly ? '正式单场计时 · 取最快完赛' : job.qualification ? '历史资格评估' : '常规评估',
    job.resume ? '来源模型 ' + job.resume : '从零开始',
  ].join(' · ') : '';
  get('change-log').textContent = [...(job?.changes ?? []).map(change =>
    new Date(change.time).toLocaleString() + ' · ' + (change.continued ? '继续原任务' : '创建任务') +
    ' · 学习率 ' + change.learningRate + (Number.isInteger(change.step) ? ' · 累计第 ' + change.step + ' 步生效' : '')),
    ...(job?.periodic ?? []).slice(-8).map(row => `${row.steps} 步阶段评估 · ${row.outcome} · ${clock(row.timeMs)} · 碰撞 ${row.crashes}`),
    ...(job?.rollback ? [`第 ${job.rollback.steps} 步恢复最快模型，学习率 ${job.rollback.learningRate}`] : []),
    ...(job?.demonstration ? [`按键模仿 ${job.demonstration.frames} 帧 · ${job.demonstration.epochs} 轮`] : []),
    ...(job?.settings ? Object.entries(job.settings).map(([key, value]) => `${schema[key]?.label ?? key} ${value}`) : []),
    ...(job?.stopReason && job.stopReason !== 'target' ? [`结束原因 ${({ 'early-stop': '阶段成绩未改善',
      'time-budget': '达到时长预算', 'step-budget': '达到步数上限' })[job.stopReason] ?? job.stopReason}`] : []),
  ].join('\n');
  plot(job?.monitor?.recent ?? []);
}

function showTasks(jobs, workers, remoteEnabled, archiveSelection) {
  const select = get('task-list');
  const choices = page === 'training-history' ? jobs.filter(job => !activeTraining(job))
    : page === 'training-current' ? jobs.filter(job => activeTraining(job) || job.name === selectedId) : [...jobs];
  if (archiveSelection && !choices.some(job => job.name === archiveSelection.name)) choices.push(archiveSelection);
  const key = choices.map(job => job.name + ' ' + job.status).join(',');
  if (key !== taskListKey) {
    taskListKey = key;
    select.replaceChildren(...choices.map(job => new Option(
      (labels[job.status] ?? '已归档') + ' · ' + (job.modelLabel ?? job.name) + (job.cores ? ' · ' + job.cores + ' 核' : ''), job.name,
    )));
  }
  const choice = choices.find(job => job.name === selectedId) ?? choices.find(activeTraining) ?? choices[0];
  if (choice) select.value = choice.name;
  select.disabled = !choices.length;
  showJob(choice);
  const busy = jobs.some(job => !job.remote && active.has(job.status));
  const online = workers.filter(worker => worker.online);
  const field = form.elements.workerId;
  field.closest('.parameter-row').hidden = !remoteEnabled;
  const signature = JSON.stringify(workers.map(({ id, display, online, busy }) => [id, display, online, busy]));
  if (signature !== workerKey) {
    workerKey = signature;
    field.replaceChildren(new Option('本机', ''), ...online.map(worker => {
      const option = new Option(worker.display + ' · 现有训练单位仅支持本机', worker.id);
      option.disabled = true;
      return option;
    }));
    get('worker-list').replaceChildren(...workers.map(worker => {
      const row = document.createElement('li');
      row.textContent = worker.display + ' · ' + (worker.online ? worker.busy ? '运行中' : '空闲' : '已离线');
      return row;
    }));
  }
  return busy;
}

export function initializeTraining() {
  const groups = configureForm();
  const dock = form.querySelector('.setup-dock');
  new ResizeObserver(() => {
    if (dock.offsetHeight) document.documentElement.style.setProperty('--dock-clearance', (dock.offsetHeight + 16) + 'px');
  }).observe(dock);
  const modelSelect = get('training-model');
  const modelPicker = get('model-picker');
  const modelName = get('training-model-name');
  let models = [];
  let modelKey;
  let source;
  let newModelSettings;
  let launchSource;
  const fastestMember = rows => rows.reduce((best, row) => (row.fastest?.timeMs ?? Infinity) < (best?.fastest?.timeMs ?? Infinity) ? row : best, rows[0]);
  let selectedModel;
  let latestJobs = [];
  let blocked = true;
  let readiness;
  let failures = 0;
  let lastSuccess;
  let wasOffline = false;
  let hideRecovery;
  let receipt;
  let focusReceipt = false;
  let invalidField;
  get('launch-fix-field').onclick = () => { if (invalidField) focusLaunchField(invalidField); };
  function showConnection() {
    const disconnected = failures >= 2;
    const state = disconnected ? 'offline' : readiness?.ready === false ? 'missing'
      : readiness?.ready ? 'ready' : 'checking';
    const link = get('machine-link');
    link.dataset.state = state;
    link.href = state === 'ready' ? '#training-current' : '#environment-heading';
    const label = { ready: workerBusy ? '训练中' : '训练就绪', checking: '检测中', offline: '连接中断', missing: '环境待修复' }[state];
    get('worker-state').textContent = label;
    link.title = lastSuccess ? '最近成功连接 ' + lastSuccess.toLocaleTimeString('zh-CN') : '正在连接本机服务';
    if (disconnected === wasOffline) return;
    wasOffline = disconnected;
    clearTimeout(hideRecovery);
    const notice = get('connection-notice');
    notice.dataset.state = disconnected ? 'offline' : 'recovered';
    notice.hidden = false;
    notice.showPopover?.();
    notice.textContent = disconnected ? '本机服务连接中断 · ' + (lastSuccess ? link.title : '尚未成功连接') + '。正在重连。' : '本机服务连接已恢复。';
    if (!disconnected) hideRecovery = setTimeout(() => {
      notice.hidePopover?.();
      notice.hidden = true;
      notice.textContent = '';
    }, 3500);
  }
  let workerBusy = false;
  let scheduler;
  const slotsForm = get('training-slots-form');
  const slotsInput = get('training-slots');
  const slotsSubmit = slotsForm.querySelector('button');
  let changingSlots = false;
  let editingSlots = false;
  slotsInput.addEventListener('change', () => { editingSlots = true; });
  slotsForm.addEventListener('submit', async event => {
    event.preventDefault();
    changingSlots = true;
    slotsSubmit.disabled = true;
    const status = get('training-slots-status');
    try {
      const saved = await post('/api/training/slots', { slots: Number(slotsInput.value) });
      status.textContent = '已保存 · 最多同时运行 ' + saved.slots + ' 项';
      editingSlots = false;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      changingSlots = false;
      await refresh();
    }
  });
  const updateLaunchSummary = () => {
    const byRace = get('budget-unit').value === 'races';
    get('edit-training-budget').setAttribute('aria-controls', byRace ? 'race-target' : 'hour-target');
    const budget = byRace ? form.elements.races : form.elements.hours;
    const count = budget.value + (byRace ? ' 局' : ' 小时');
    const fixed = byRace && page === 'training-fixed';
    const cars = parameterFields.get('environments').value;
    const override = get('parameter-mode').value === 'custom' ? custom.value('environments') : undefined;
    const fleet = byRace || Number(override ?? cars) === 1 ? '单车' : (override ?? cars) + ' 辆虚拟车';
    get('training-launch-summary').textContent = [budget.validity.valid ? (fixed ? '每段 ' : '本次 ') + count : '训练量待修正', fleet,
      launchSource ? (launchSource.fastest ? '从最快封存开始' : '从最近封存开始') : source ? '待匹配驾驶协议' : '从零开始',
      fixed ? '封存后继续' : byRace ? '' : '到时完成当前学习批次后停止'].filter(Boolean).join(' · ');
  };
  function updateModel() {
    const model = models.find(item => item.id === modelSelect.value);
    const { track, kart } = currentSelection();
    const matches = (model?.selections ?? []).filter(item => item.track === track && item.kart === kart && matchesInstalledRace(item));
    const members = matches.filter(item => item.hasPolicy);
    const member = fastestMember(members);
    const legacyImport = matches.some(item => item.recoverable && !item.hasPolicy);
    get('training-model-name-field').hidden = Boolean(model);
    const modelTitle = model?.label ?? (modelName.value.trim() || '新建模型');
    get('training-model-title').textContent = modelTitle;
    get('model-picker').title = modelTitle;
    if (page === 'training-manual' || page === 'training-fixed') {
      const pictured = member ?? model?.selections[0];
      paintKart(get('training-model-photo'), kartFor(pictured?.kart));
    }
    if (source?.name !== member?.name) {
      const field = parameterFields.get('environments');
      if (!source) newModelSettings = { ...readSettings(), environments: field.disabled ? Number(field.dataset.hourly || 16) : field.valueAsNumber };
      const settings = member ? { ...archivedSettings(member.settings), demoEpochs: 0 } : newModelSettings;
      field.dataset.hourly = String(settings.environments);
      setSettings({ ...settings, environments: field.disabled ? 1 : settings.environments });
    }
    source = member;
    const settings = members.length ? readSettings() : {};
    if (members.length && get('parameter-mode').value === 'custom') Object.assign(settings, custom.overrides());
    launchSource = fastestMember(members.filter(item => contract(item.settings, 'full') === contract(settings, 'full')));
    get('training-source-help').textContent = launchSource ? (launchSource.fastest ? '从最快正式成绩开始' : '从最近封存开始')
      : member ? '驾驶协议与封存不一致' : legacyImport ? '在历史任务恢复导入的检查点' : model ? '此图车首次训练' : '从零开始';
    const issue = !model && !modelName.value.trim() ? { field: modelName, message: '填写模型名称' } : launchFieldIssue(form, readSettings, custom);
    const hint = failures >= 2 ? '等待本机服务重新连接' : readiness?.ready === false ? '缺少训练条件 · ' + readiness.missing.join('、')
      : !readiness?.ready ? '正在检测本机训练环境' : blocked ? '请先在设置中启用迁移后的调度'
      : !selectionReady() ? '请先选择可训练的地图和车型'
      : issue ? issue.message : member && !launchSource ? '请沿用封存的驾驶协议，或选择新建模型' : !member && legacyImport ? '请从历史任务恢复导入的检查点' : '';
    submit.disabled = submitting || Boolean(hint);
    const notice = hint || (scheduler?.occupied >= scheduler?.slots ? '训练槽已满，派发后将排队。' : '');
    if (get('launch-hint').textContent !== notice) get('launch-hint').textContent = notice;
    get('launch-repair').hidden = readiness?.ready !== false;
    if (invalidField && invalidField !== issue?.field) {
      invalidField.removeAttribute('aria-invalid');
      invalidField.removeAttribute('aria-errormessage');
    }
    invalidField = issue?.field;
    invalidField?.setAttribute('aria-invalid', 'true');
    if (issue && hint === issue.message) invalidField?.setAttribute('aria-errormessage', 'launch-hint');
    else invalidField?.removeAttribute('aria-errormessage');
    get('launch-fix-field').hidden = !invalidField || hint !== issue?.message;
    updateLaunchSummary();
  }
  modelSelect.addEventListener('change', updateModel);
  modelPicker.addEventListener('click', () => {
    const { track, kart } = currentSelection();
    const rows = [{ id: '', title: '新建模型', ready: true, condition: '从零开始', placeholder: '新建模型', details: [] },
      ...models.map(model => {
        const member = model.selections.find(item => item.track === track && item.kart === kart) ?? model.selections[0];
        return modelCard(model, member, member?.hasPolicy ? '已封存' : '尚无已发布模型');
      })];
    void chooseModel(modelPicker, modelSelect.value, rows, id => {
      modelSelect.value = id;
      updateModel();
    });
  });
  modelName.addEventListener('input', updateModel);
  get('edit-training-budget').onclick = () => {
    const field = get(get('budget-unit').value === 'races' ? 'race-target' : 'hour-target');
    field.focus({ preventScroll: true });
    field.scrollIntoView({ block: 'center' });
    field.select();
  };
  form.addEventListener('input', () => { get('form-message').textContent = ''; queueMicrotask(updateModel); });
  form.addEventListener('change', () => queueMicrotask(updateModel));
  for (const id of ['race-target', 'hour-target']) get(id).addEventListener('input', updateLaunchSummary);
  const custom = setupCustomTraining(groups, key => {
    const input = parameterFields.get(key) ?? form.elements[key];
    return input.type === 'checkbox' ? input.checked : input.valueAsNumber;
  }, ({ settings }) => validateSettings(applySettingOverrides(readSettings(), settings)));
  get('custom-training').addEventListener('custom-fields-changed', () => queueMicrotask(updateModel));
  addEventListener('ppkdc-page', event => {
    const automatic = event.detail === 'training-fixed';
    if (!automatic && event.detail !== 'training-manual') {
      if (['training-current', 'training-history'].includes(event.detail)) void refresh();
      return;
    }
    get('training-kind-note').textContent = automatic ? '按局分段持续练，按小时到期结束。' : '训练一轮，保留最快正式成绩。';
    submit.textContent = automatic ? '开始持续训练' : '派发后台训练';
    updateLaunchSummary();
    void refresh();
  });
  const theme = get('theme-mode');
  theme.value = localStorage.getItem('ppkdc-theme') ?? 'dark';
  const setTheme = () => { document.documentElement.dataset.theme = theme.value; localStorage.setItem('ppkdc-theme', theme.value); };
  setTheme();
  theme.addEventListener('change', setTheme);
  get('demo-preset').addEventListener('click', () => {
    modelSelect.value = '';
    updateModel();
    setSettings({ ...defaults, engineGrade: 9, fullTicks: 1, instant: true, startBoost: true, nitroInventory: true,
      originalVehicle: false, extendedObservation: false, detailedObservation: false, techniqueObservation: false, multiHeadActions: false,
      demoEpochs: 3, driftReward: 0.08, nitroReward: 0.1, instantReward: 0.1 });
    get('form-message').textContent = '已载入疾影 迅参考预设，使用与示范按键配套的基础观察和单头动作。';
  });
  const selectJob = (job, continueTraining) => {
    selectedId = job.name;
    get('job-action-status').textContent = '';
    const destination = activeTraining(job) ? 'training-current' : 'training-history';
    if (page !== destination) location.hash = destination;
    const focus = () => {
      const inspector = get('task-inspector');
      inspector.dataset.run = job.name;
      if (!inspector.open) inspector.showModal();
      if (continueTraining) {
        const input = ['append-races', 'resume-hours', 'continue'].map(get).find(control => !control.disabled && !control.closest('[hidden]'));
        if (input) return input.focus({ preventScroll: true });
      }
      get('job-heading').focus({ preventScroll: true });
    };
    if (page === destination) { showJob(job); get('task-list').value = job.name; focus(); }
    else addEventListener('ppkdc-page', () => {
      showJob(job);
      get('task-list').value = job.name;
      focus();
    }, { once: true });
    void refresh();
  };
  const taskAction = async (name, action) => {
    const message = get(page === 'training-current' ? 'current-action-status' : 'monitor-action-status');
    try {
      await post('/api/training/' + encodeURIComponent(name) + '/' + action, {});
      message.textContent = action === 'cancel' ? '已取消排队。' : '等待封存，完成当前学习批次后停止。';
    } catch (error) {
      message.textContent = error.message;
    }
    await refresh();
  };
  const desk = initializeTrainingDesk(selectJob, taskAction, refresh);
  addEventListener('ppkdc-page', () => { if (get('task-inspector').open) get('task-inspector').close(); });
  addEventListener('ppkdc-history-analysis', ({ detail }) => desk.analyze(detail));
  addEventListener('ppkdc-history-job', ({ detail }) => {
    const job = desk.jobFor(detail.run) ?? latestJobs.find(item => item.name === detail.run);
    if (job) selectJob(job, detail.resume);
  });
  get('job-analysis').onclick = () => desk.analyze(selectedTask);
  async function refresh() {
    const version = ++refreshVersion;
    const query = new URLSearchParams(currentSelection()).toString();
    if (loadedSelection !== query) {
      submit.disabled = true;
    }
    try {
      const { readiness: environment, jobs, driverUpdates, models: availableModels, archiveRuns, workers, host,
        migrationHeld, remoteEnabled, trackStats, bestRaces, recordRevision, scheduler: dispatchState } =
        await (await request('/api/status?' + query, { signal: AbortSignal.timeout(12000) })).json();
      if (version !== refreshVersion) return;
      readiness = environment;
      localLaunchReady = Boolean(environment?.ready && !migrationHeld);
      failures = 0;
      lastSuccess = new Date();
      loadedSelection = query;
      latestJobs = jobs;
      models = availableModels ?? [];
      modelPicker.disabled = false;
      const nextKey = JSON.stringify(models.map(({ id, label }) => [id, label]));
      if (modelKey !== nextKey) {
        const keep = selectedModel ?? modelSelect.value;
        modelSelect.replaceChildren(new Option('新建模型', ''), ...models.map(model => new Option(model.label, model.id)));
        modelSelect.value = models.some(model => model.id === keep) ? keep : '';
        selectedModel = undefined;
        modelKey = nextKey;
      }
      updateTrackStats(trackStats ?? {});
      const records = bestRaces ?? [];
      get('all-best').textContent = records.length ? '按游戏版本、赛道、圈数和赛制比较完赛。' : '完成首次正式计时赛后，这里会显示对应赛制的最快成绩。';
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
            row.dataset.recordId = record.recordId;
            games.dataset.action = 'play';
            games.textContent = '播放回放';
            games.addEventListener('click', () => dispatchEvent(new CustomEvent('ppkdc-record-run', {
              detail: { run: record.run ?? '', id: record.recordId },
            })));
            row.append(games);
          } else {
            const note = document.createElement('small');
            note.textContent = '回放未留存';
            row.append(note);
          }
          return row;
        }));
      }
      workerBusy = showTasks(jobs, workers ?? [], remoteEnabled, archiveRuns?.find(job => job.name === selectedId));
      dispatchEvent(new CustomEvent('ppkdc-archive-status', { detail: { models, jobs, recordRevision } }));
      scheduler = dispatchState;
      if (scheduler && !editingSlots) slotsInput.value = String(scheduler.slots);
      slotsSubmit.disabled = changingSlots || !scheduler || migrationHeld;
      desk.render(jobs, archiveRuns ?? [], models, driverUpdates, scheduler);
      get('migration-hold').hidden = !migrationHeld;
      blocked = migrationHeld;
      showConnection();
      if (receipt && page === 'training-current') {
        const job = latestJobs.find(item => item.name === receipt.name) ?? archiveRuns?.find(item => item.name === receipt.name);
        const card = [...get('current-job-cards').children].find(item => item.dataset.job === receipt.name);
        get('current-receipt').hidden = false;
        const message = receipt.label + ' · ' + (job ? labels[job.status] ?? '已归档' : '已派发');
        if (get('current-receipt-status').textContent !== message) get('current-receipt-status').textContent = message;
        get('receipt-job').hidden = !job;
        get('receipt-job').onclick = () => selectJob(job);
        if (focusReceipt) {
          const target = card?.querySelector('h3') ?? get('current-receipt-status');
          target.tabIndex = -1;
          target.focus();
          focusReceipt = false;
        }
      }
      updateModel();
      if (migrationHeld || !readiness?.ready) {
        get('continue').disabled = true;
        get('resume-rate').disabled = true;
        get('resume-hours').disabled = true;
        get('append-races').disabled = true;
      }
      get('host-resources').textContent = host
        ? '主机 ' + host.cpus + ' 逻辑核 · 可用内存 ' + (host.freeBytes / 2 ** 30).toFixed(1) + ' / ' +
          (host.memoryBytes / 2 ** 30).toFixed(1) + ' GiB · ' + (host.compute?.cuda ? 'CPU / CUDA' : 'CPU') : '';
      const sampling = jobs.filter(job => !job.remote && active.has(job.status) && Number.isFinite(job.decisionsPerSecond));
      if (sampling.length) get('host-resources').textContent += ' · 本机采样 ' +
        Math.round(sampling.reduce((total, job) => total + job.decisionsPerSecond, 0)) + ' 决策/秒';
      const device = form.elements.device;
      device.querySelector('option[value=cuda]').disabled = !host?.compute?.cuda || Boolean(form.elements.workerId.value);
      if (device.selectedOptions[0]?.disabled) device.value = 'cpu';
    } catch (error) {
      if (version === refreshVersion) {
        failures++;
        if (failures >= 2) { localLaunchReady = false; get('continue').disabled = true; }
        showConnection();
        updateModel();
      }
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
    get('training-created-link').hidden = true;
    const fields = form.elements;
    try {
      const settings = readSettings();
      const automatic = page === 'training-fixed';
      const byRace = get('budget-unit').value === 'races';
      const mode = get('parameter-mode').value;
      const customParameters = mode === 'custom' ? custom.profile() : undefined;
      if (byRace || (customParameters?.parameters.demoEpochs?.value ?? settings.demoEpochs) > 0) settings.environments = 1;
      if (!customParameters) validateSettings(settings);
      const seeds = seedList(form);
      const { name, modelId } = await post('/api/training', {
        ...(byRace ? { targetRaces: fields.races.valueAsNumber } : { trainingHours: fields.hours.valueAsNumber }),
        fastestOnly: true,
        ...(automatic ? { automatic: true } : {}),
        ...(fields.course.value ? { course: fields.course.value } : {}),
        ...(fields.course.value === 'drill' ? { focusSection: fields.focusSection.valueAsNumber,
          flyingStart: fields.flyingStart.checked } : {}),
        seed: fields.seed.valueAsNumber, customParameters,
        learningRate: fields.learningRate.valueAsNumber,
        ...(modelSelect.value ? { modelId: modelSelect.value } : { modelLabel: modelName.value.trim() }),
        cores: fields.cores.valueAsNumber,
        device: fields.device.value,
        workerId: fields.workerId.value, policyMode: 'full', settings, seeds,
        ...currentSelection(),
      });
      selectedId = name;
      selectedModel = modelId;
      receipt = { name, label: get('training-model-title').textContent };
      focusReceipt = true;
      get('new-again').href = '#' + page;
      get('form-message').textContent = '';
      location.hash = 'training-current';
    } catch (error) {
      get('form-message').textContent = error.message;
    } finally {
      submitting = false;
      await refresh();
    }
  });
  get('task-list').addEventListener('change', event => {
    selectedId = event.target.value;
    get('job-action-status').textContent = '';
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
      selectedModel = result.name;
      location.hash = runsAutomatically(result) ? 'training-fixed' : 'training-manual';
      message.textContent = '已导入 ' + result.name + (result.targetRaces || result.checkpointRaces
        ? ' · 已保存 ' + result.completedRaces + ' 局。' : ' · 从第 ' + result.steps + ' 步继续。');
      await selectRace(result);
      await refresh();
      get('training-created-link').textContent = '查看已导入的历史任务 ↗';
      get('training-created-link').href = '#training-history';
      get('training-created-link').hidden = false;
    } catch (error) {
      message.textContent = error.message;
    } finally {
      input.value = '';
    }
  });
  form.elements.workerId.addEventListener('change', () => void refresh());
  for (const [id, action] of [['pause', 'pause'], ['continue', 'resume']]) {
    get(id).addEventListener('click', async () => {
      const name = selectedId = selectedTask;
      const message = get('job-action-status');
      get(id).disabled = true;
      try {
        if (action === 'resume' && !['resume-rate', 'resume-hours', 'append-races'].every(id => get(id).reportValidity())) return;
        let payload = {};
        if (action === 'resume') {
          if (selectedJob.imported && !selectedJob.hasPolicy) {
            if (!runsAutomatically(selectedJob)) {
              if (selectedJob.targetRaces && selectedJob.sealedRaces >= selectedJob.targetRaces) payload.appendRaces = 1;
              else if (!selectedJob.targetRaces && selectedJob.progress >= selectedJob.steps) payload.appendSteps = selectedJob.settings.nSteps;
            }
          } else {
            payload = { fromBest: true, learningRate: get('resume-rate').valueAsNumber };
            if (get('resume-hours').disabled) payload.appendRaces = get('append-races').valueAsNumber;
            else payload.trainingHours = get('resume-hours').valueAsNumber;
          }
        }
        const result = await post('/api/training/' + encodeURIComponent(name) + '/' + action, payload);
        if (action === 'resume') selectedId = result.name;
        message.textContent = action === 'pause' ? '等待封存，完成当前学习批次后停止。' : '已派发续练任务。';
        if (action === 'resume') {
          receipt = { name: result.name, label: desk.jobFor(name)?.modelLabel ?? selectedJob.modelLabel ?? name };
          focusReceipt = true;
          get('new-again').href = '#training-manual';
          get('task-inspector').close();
          location.hash = 'training-current';
        }
      } catch (error) {
        message.textContent = error.message;
      }
      await refresh();
    });
  }
  async function poll() {
    await refresh();
    setTimeout(poll, 1500);
  }
  addEventListener('ppkdc-environment', () => void refresh());
  void poll();
  addEventListener('ppkdc-archive-changed', () => void refresh());
  configureModes(groups);
  configureBudget(custom);
  return refresh;
}
