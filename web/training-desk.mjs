import { clock, get, post, raceClock, request } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';
import { canPauseTraining, courseTitle } from './workbench.mjs';
import { action, bestTime, currentCard, element as node, historyTable, metric, performancePanel, showLineage, started, stateLabel } from './task-monitor.mjs';

export const activeTraining = job => ['queued', 'starting', 'running', 'pausing', 'evaluating'].includes(job.status);
const outcomes = { finished: '完赛', stalled: '停滞', timeout: '超时', 'drill-clear': '通过目标赛段' };
const protocolName = job => job.raceProtocol?.definition?.physics === 'kartsim-vehicle-v1' || job.settings?.originalVehicle
  ? '原车物理' : '旧夹具物理';
const number = new Intl.NumberFormat('zh-CN');

export function initializeTrainingDesk(select, taskAction, refresh) {
  const cards = get('current-job-cards');
  const dialog = get('training-analysis');
  const analysisStatus = get('analysis-status');
  let all = new Map();
  let cardKey;
  let analysisRequest;
  let analyzedName;
  let analysisVersion = 0;
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    analysisVersion++;
    analyzedName = undefined;
    analysisRequest?.abort();
  });

  function analyze(name) {
    const job = all.get(name);
    if (!job) return;
    analysisRequest?.abort();
    const version = ++analysisVersion;
    analyzedName = name;
    dialog.dataset.run = name;
    const episodes = job.episodes ?? [];
    const recent = job.monitor?.recent ?? [];
    get('analysis-task').textContent = [job.modelLabel ?? name, selectionTitle(job), stateLabel[job.status] ?? '已结束',
      '种子 ' + (job.seed ?? '—')].join(' · ');
    get('analysis-performance').replaceChildren(performancePanel(job, all.get(job.derivedFrom?.run ?? job.resume)));
    get('analysis-recent').replaceChildren(...(recent.length ? recent.slice().reverse().map((row, index) => {
      const label = row.outcome === 'finished' ? raceClock(row.timeMs) : '未完赛';
      return node('li', '第 ' + (recent.length - index) + ' 场 · ' + label +
        (Number.isFinite(row.elapsedSeconds) ? ' · 已练 ' + (row.elapsedSeconds / 3600).toFixed(2) + ' h' : '') +
        (Number.isFinite(row.crashes) ? ' · 碰撞 ' + row.crashes + ' 次' : ''));
    }) : [node('li', '暂无正式计时赛。')]));
    const metrics = get('analysis-metrics');
    metrics.replaceChildren();
    metrics.append(metric('课程与协议', (courseTitle(job.course) ?? '常规训练') + ' · ' + protocolName(job)),
      metric('最近封存', job.publication?.latest ?? (job.sealedSteps ? number.format(job.sealedSteps) + ' 步' : '—')));
    if (job.courseDecisions) metrics.append(metric('正式 / 练习决策',
      number.format(job.courseDecisions.formal) + ' / ' + number.format(job.courseDecisions.practice)));
    if (job.focusSection != null) metrics.append(metric('专项目标', `第 ${job.focusSection} 段${job.flyingStart ? ' · 带速起步' : ''}`));
    if (job.courseReview) metrics.append(metric('基础试跑', (job.courseReview.ready ? '已通过' : '当前未通过') +
      ' · 调试 ' + job.courseReview.debugFinished + ' / ' + job.courseReview.debugTotal));
    get('analysis-samples').replaceChildren(...(episodes.length ? episodes.slice(-12).reverse().map(row => node('li',
      '第 ' + number.format(row.steps) + ' 步 · ' + (outcomes[row.outcome] ?? '未完赛') + ' · ' + clock(row.timeMs) +
      ' · 碰撞 ' + row.crashes + (row.practice ? ' · 练习起点第 ' + row.practice.section + ' 段' : '') +
      (Number.isFinite(row.distance) && row.outcome !== 'finished' ? ' · 结束进度 ' + Math.round(row.distance) + ' 米' : '')))
      : [node('li', '暂无训练采样。')]));
    const replays = get('analysis-replays');
    const samples = [['最快完赛', job.replays?.best], ['最近一局', job.replays?.latest],
      ['最远未完赛', job.replays?.farthest], ['常见卡点', job.replays?.bottleneck]];
    analysisStatus.textContent = samples.some(([, sample]) => sample?.available === false)
      ? '部分单局已清理。'
      : samples.some(([, sample]) => sample) ? '' : '暂无训练单局。';
    const replayButtons = samples.filter(([, sample]) => sample).map(([label, sample]) => action(
      label + ' · ' + (label === '最远未完赛' ? Math.round(sample.distance) + ' 米'
        : sample.count ? '第 ' + Math.max(1, sample.lap) + ' 圈第 ' + sample.section + ' 段 · ' + sample.count + ' 次'
        : clock(sample.timeMs)) + (sample.available === false ? ' · 已清理' : ''), async () => {
        if (sample.available === false) {
          analysisStatus.textContent = '这一局的按键已清理。模型重测会生成新的诊断记录。';
          return;
        }
        for (const button of replayButtons) button.disabled = true;
        analysisRequest?.abort();
        analysisRequest = new AbortController();
        const { signal } = analysisRequest;
        try {
          await request('/api/records/' + encodeURIComponent(sample.id), { signal });
          if (!signal.aborted) {
            dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: name, id: sample.id, trigger: replayButtons.find(item => item.textContent.startsWith(label)) } }));
          }
        } catch (error) {
          if (!signal.aborted) analysisStatus.textContent = error.message;
        } finally {
          for (const button of replayButtons) button.disabled = false;
        }
      }));
    const formalReplays = [];
    for (const [label, race] of [['最好成绩', job.monitor?.best], ['最近一次', job.monitor?.last], ['最远未完赛', job.monitor?.farthest]]) {
      if (!race) continue;
      const saved = race.raceRecord && race.recordAvailable === true;
      if (!saved && !race.canRetest) continue;
      const button = action((saved ? '观看' : '生成') + label + '回放', async () => {
        for (const item of formalReplays) item.disabled = true;
        analysisStatus.textContent = saved ? '正在读取单局回放。' : '正在用该场封存重测。';
        try {
          let id = saved ? 'local~' + name + '~' + race.raceRecord : null;
          if (saved) await request('/api/records/' + encodeURIComponent(id));
          if (!saved) {
            const result = await post('/api/records/retest', { run: name, generation: race.generation, scenario: 'standard-v1' });
            id = result.id;
          }
          if (analysisVersion !== version || !dialog.open) return;
          if (id) {
            dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: name, id, trigger: button } }));
          } else analysisStatus.textContent = '该次测跑未保存回放。';
        } catch (error) {
          if (analysisVersion === version) analysisStatus.textContent = error.message;
        } finally {
          for (const item of formalReplays) item.disabled = false;
        }
      });
      formalReplays.push(button);
    }
    if (formalReplays.length) analysisStatus.textContent = '';
    replays.replaceChildren(...formalReplays, ...replayButtons);
    if (job.hasPolicy) {
      const retest = action('用最近封存重测', async () => {
        retest.disabled = true;
        analysisStatus.textContent = '正在用封存模型进行一局正式起步重测。';
        try {
          const result = await post('/api/records/retest', { run: name });
          if (!dialog.open || analyzedName !== name) return;
          if (result.id) {
            dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: name, id: result.id, trigger: retest } }));
          } else analysisStatus.textContent = '重测结束 · ' + (outcomes[result.outcome] ?? '未完赛') + ' · 未进入同赛制前十。';
        } catch (error) {
          if (analyzedName === name) analysisStatus.textContent = error.message;
        } finally {
          retest.disabled = false;
        }
      });
      replays.append(retest);
    }
    for (const [label, course, available] of [
      ['从最快封存派生', undefined, !job.fastestOnly && (job.publication?.fastest || job.publication?.champion)],
      ['派生圈速精修', 'refinement', job.publication?.foundation],
    ]) {
      if (!available) continue;
      const derive = action(label, async () => {
        derive.disabled = true;
        try {
          await post('/api/training/' + encodeURIComponent(name) + '/derive', course ? { course } : {});
          dialog.close();
          location.hash = 'training-current';
        } catch (error) {
          if (analyzedName === name) analysisStatus.textContent = error.message;
          derive.disabled = false;
        }
      });
      derive.disabled = activeTraining(job);
      replays.append(derive);
    }
    if (!dialog.open) dialog.showModal();
  }

  let history = [];
  let historyKey;
  let modelFor = new Map();
  let updates;
  let updating = false;
  const filters = [get('history-model'), get('data-track'), get('data-kart')];
  const lineage = name => {
    const job = all.get(name);
    if (job) showLineage(job, all, get('task-lineage'), get('analysis-lineage'));
  };
  const controls = {
    analyze, lineage, inspect: select, taskAction, canPause: canPauseTraining,
    canResume: job => !job.remote && job.versionReady !== false && (job.hasPolicy || job.imported && job.recoverable) &&
      ['complete', 'paused', 'failed', 'cancelled'].includes(job.status) && !job.slotOccupied && job.policyMode !== 'speed',
    live: job => {
      dispatchEvent(new CustomEvent('ppkdc-live-model', { detail: { name: job.name, track: job.track,
        kart: job.kart, label: job.modelLabel, generation: job.liveGeneration } }));
    },
    records: run => dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: run })),
  };

  function drawHistory() {
    if (document.documentElement.dataset.page !== 'training-history') return;
    const [model, track, kart] = filters.map(select => select.value);
    const rows = history.filter(job => (!model || modelFor.get(job.name) === model) && (!track || job.track === track) && (!kart || String(job.kart) === kart));
    get('job-count').textContent = rows.length + ' 个任务 · 按创建时间从新到旧';
    historyTable(get('history-list'), rows, controls);
  }
  filters.forEach(filter => filter.addEventListener('change', drawHistory));
  addEventListener('ppkdc-history-filter', ({ detail }) => {
    get('history-filters').open = true;
    filters[0].value = detail;
    filters[1].value = filters[2].value = '';
    historyKey = undefined;
    drawHistory();
  });

  function setFilter(select, entries, placeholder) {
    const choices = [...new Map(entries)].sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'zh-CN'));
    const key = JSON.stringify(choices);
    if (select.dataset.signature === key) return;
    const value = select.value;
    select.dataset.signature = key;
    select.replaceChildren(new Option(placeholder, ''), ...choices.map(([id, title]) => new Option(title, id)));
    select.value = choices.some(([id]) => String(id) === value) ? value : '';
  }

  function driverStatus() {
    const button = get('update-drivers');
    const busy = updating || updates?.running;
    button.disabled = busy || !updates?.pending;
    button.textContent = busy ? '正在更新司机…' : '更新所有未更新司机';
    get('task-driver-status').textContent = updates?.running ? '正在准备 ' + updates.completed + ' / ' + updates.total
      : updates?.errors?.length ? updates.errors.join(' · ') : updates ? '待更新 ' + updates.pending + ' 个' : '司机状态待读取';
  }
  get('update-drivers').onclick = async () => {
    updating = true;
    driverStatus();
    try {
      await post('/api/drivers/update-missing', {});
      await refresh();
    } catch (error) { get('current-action-status').textContent = error.message; }
    finally { updating = false; driverStatus(); }
  };

  function countdowns() {
    for (const cell of cards.querySelectorAll('[data-updated-at]')) {
      cell.firstElementChild.textContent = Date.now() - Number(cell.dataset.updatedAt) > 90000 ? '下一场 · 数据延迟' : '下一场';
    }
    for (const item of cards.querySelectorAll('[data-until]')) {
      const seconds = Math.max(0, Math.ceil((Number(item.dataset.until) - Date.now()) / 1000));
      item.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    }
  }
  setInterval(countdowns, 1000);

  function render(jobs, archiveRuns, models, driverUpdates, scheduler) {
    all = new Map(archiveRuns.map(job => [job.name, job]));
    for (const job of jobs) all.set(job.name, { ...all.get(job.name), ...job });
    scheduler?.queue.forEach(({ name, wait }, index) => {
      const job = all.get(name);
      if (job) Object.assign(job, { queuePosition: index + 1, queueWait: wait });
    });
    for (const model of models) {
      for (const member of model.selections) {
        const job = all.get(member.name);
        if (job) all.set(member.name, { ...member, ...job, modelLabel: model.label, liveGeneration: member.liveGeneration });
      }
    }
    updates = driverUpdates;
    driverStatus();
    modelFor = new Map(models.flatMap(model => model.selections.map(row => [row.name, model.id])));
    history = [...all.values()].filter(job => !activeTraining(job)).sort((a, b) =>
      (Date.parse(started(b)) || 0) - (Date.parse(started(a)) || 0) || a.name.localeCompare(b.name));
    setFilter(filters[0], models.map(model => [model.id, model.label]), '全部模型');
    setFilter(filters[1], history.filter(job => job.track).map(job => [job.track, selectionTitle(job).split(' / ')[0]]), '全部地图');
    setFilter(filters[2], history.filter(job => job.kart != null).map(job => [job.kart, selectionTitle(job).split(' / ').at(-1)]), '全部车型');
    const historySignature = JSON.stringify(history.map(job => [job.name, selectionTitle(job), modelFor.get(job.name), job.modelLabel, job.status, started(job), job.seed,
      bestTime(job), job.monitor?.last, job.monitor?.pace?.elapsedSeconds, job.monitor?.exports, job.hasPolicy,
      job.liveGeneration, job.recoverable, job.versionReady, job.slotOccupied, job.groupBlocking]));
    if (document.documentElement.dataset.page === 'training-history' && historyKey !== historySignature) {
      historyKey = historySignature;
      drawHistory();
    }
    const active = [...all.values()].filter(activeTraining).sort((a, b) =>
      (a.queuePosition ?? 0) - (b.queuePosition ?? 0) ||
      (bestTime(a) ?? Infinity) - (bestTime(b) ?? Infinity) || a.name.localeCompare(b.name));
    get('training-active-count').textContent = active.length ? String(active.length) : '';
    get('current-count').textContent = scheduler
      ? '本机运行 ' + scheduler.occupied + '/' + scheduler.slots + ' · 排队 ' + scheduler.queue.length
      : '进行中 ' + active.length + ' 个';
    if (document.documentElement.dataset.page !== 'training-current') return;
    const empty = get('current-jobs-empty');
    empty.hidden = active.length > 0;
    if (!active.length && !empty.querySelector('a')) {
      const next = node('a', '新建任务');
      next.href = '#training-manual';
      empty.replaceChildren(node('strong', '没有进行中的任务'), document.createTextNode('　'), next);
    }
    const signature = JSON.stringify(active.map(job => [job.name, job.modelLabel, selectionTitle(job), job.status, job.monitor, job.progress, job.steps,
      job.targetRaces, job.completedRaces, job.trainingSeconds, job.segmentProgress, job.sessionSeconds, job.trainingElapsedSeconds,
      job.sealedSteps, job.versionReady, job.hasPolicy, job.settings, job.queuePosition, job.queueWait, job.allocation,
      bestTime(all.get(job.derivedFrom?.run ?? job.resume))]));
    if (signature === cardKey) return;
    cardKey = signature;
    const open = new Set([...cards.querySelectorAll('details[open]')].map(detail =>
      detail.closest('[data-job]').dataset.job + '/' + (detail.className || detail.dataset.metric)));
    const prior = document.activeElement;
    const focusedJob = cards.contains(prior) ? prior.closest('[data-job]')?.dataset.job : null;
    cards.replaceChildren(...active.map(job => currentCard(job, all, controls)));
    for (const detail of cards.querySelectorAll('details')) {
      detail.open = open.has(detail.closest('[data-job]').dataset.job + '/' + (detail.className || detail.dataset.metric));
    }
    if (focusedJob) {
      const owner = [...cards.children].find(item => item.dataset.job === focusedJob);
      const replacement = prior.tagName === 'H3' ? owner?.querySelector('h3') :
        [...(owner?.querySelectorAll('button,summary,a') ?? [])].find(item => item.textContent === prior.textContent &&
          item.closest('[data-metric]')?.dataset.metric === prior.closest('[data-metric]')?.dataset.metric);
      replacement?.focus({ preventScroll: true });
    }
    countdowns();
  }
  return { analyze, render, jobFor: name => all.get(name) };
}
