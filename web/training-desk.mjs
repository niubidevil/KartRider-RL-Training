import { clock, get, post, raceClock, request } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';
import { automaticProgress, canPauseTraining, courseTitle, summarizeEpisodes } from './workbench.mjs';

export const activeTraining = job => ['queued', 'running', 'pausing', 'evaluating'].includes(job.status);
const state = { queued: '等待执行', running: '训练中', pausing: '等待封存', evaluating: '评估中' };
const outcomes = { finished: '完赛', stalled: '停滞', timeout: '超时' };
const protocolName = job => job.raceProtocol?.definition?.physics === 'kartsim-vehicle-v1' || job.settings?.originalVehicle
  ? '原车物理' : '旧夹具物理';
const number = new Intl.NumberFormat('zh-CN');
const node = (tag, text, className) => {
  const element = Object.assign(document.createElement(tag), { textContent: text ?? '' });
  if (className) element.className = className;
  return element;
};
const action = (text, run) => Object.assign(node('button', text), { type: 'button', onclick: run });
const metric = (label, value) => {
  const cell = node('div');
  cell.append(node('dt', label), node('dd', value));
  return cell;
};

export function taskPhoto(job, className) {
  const photo = node('img', '', className);
  photo.alt = '';
  photo.loading = 'lazy';
  photo.src = '/api/track/photo?track=' + encodeURIComponent(job.track ?? 'village_R01');
  photo.onerror = () => { photo.hidden = true; };
  return photo;
}

export function initializeTrainingDesk(select, pause) {
  const cards = get('current-job-cards');
  const dialog = get('training-analysis');
  const analysisStatus = get('analysis-status');
  let all = new Map();
  let cardKey;
  let analysisRequest;
  let analyzedName;
  dialog.addEventListener('close', () => { analyzedName = undefined; analysisRequest?.abort(); });

  function analyze(name) {
    const job = all.get(name);
    if (!job) return;
    analyzedName = name;
    const episodes = job.episodes ?? [];
    const last = episodes.at(-1);
    const stats = summarizeEpisodes(episodes);
    get('analysis-task').textContent = selectionTitle(job) + ' · ' + name;
    const metrics = get('analysis-metrics');
    metrics.replaceChildren(metric('训练最快', raceClock(job.bestEpisode?.timeMs ?? stats.best)),
      metric('近 10 局有效中位', raceClock(stats.median)),
      metric('最近一局', last?.outcome === 'finished' ? raceClock(last.timeMs) : outcomes[last?.outcome] ?? '—'),
      metric('近期完赛 / 采样', stats.completed + ' / ' + episodes.length));
    metrics.append(metric('课程与协议', (courseTitle(job.course) ?? '常规训练') + ' · ' + protocolName(job)),
      metric('最近封存', job.publication?.latest ?? (job.sealedSteps ? number.format(job.sealedSteps) + ' 步' : '—')));
    if (job.courseDecisions) metrics.append(metric('正式 / 练习决策',
      number.format(job.courseDecisions.formal) + ' / ' + number.format(job.courseDecisions.practice)));
    if (job.courseReview) metrics.append(metric('基础试跑', (job.courseReview.ready ? '已通过' : '当前未通过') +
      ' · 调试 ' + job.courseReview.debugFinished + ' / ' + job.courseReview.debugTotal));
    const history = [];
    const seen = new Set();
    let parent = job;
    while (parent && !seen.has(parent.name)) {
      seen.add(parent.name);
      history.push(node('li', parent.name + (parent.seed == null ? '' : ' · 种子 ' + parent.seed) +
        (parent.learningRate == null ? '' : ' · 学习率 ' + parent.learningRate)));
      if (parent.derivedFrom) {
        history.push(node('li', '派生自封存 ' + parent.derivedFrom.generation + ' · 上游累计 ' +
          number.format(parent.derivedFrom.priorSteps) + ' 步 · 优化器重新初始化'));
      }
      if (parent.resume && !all.has(parent.resume)) {
        history.push(node('li', parent.resume + ' · 来源任务不在本机'));
        break;
      }
      parent = all.get(parent.resume);
    }
    get('analysis-lineage').replaceChildren(...history);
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
            dialog.close();
            dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: name, id: sample.id } }));
          }
        } catch (error) {
          if (!signal.aborted) analysisStatus.textContent = error.message;
        } finally {
          for (const button of replayButtons) button.disabled = false;
        }
      }));
    replays.replaceChildren(...replayButtons);
    if (job.hasPolicy) {
      const retest = action('用最近封存重测', async () => {
        retest.disabled = true;
        analysisStatus.textContent = '正在用封存模型进行一局正式起步重测。';
        try {
          const result = await post('/api/records/retest', { run: name });
          if (!dialog.open || analyzedName !== name) return;
          if (result.id) {
            dialog.close();
            dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: name, id: result.id } }));
          } else analysisStatus.textContent = '重测结束 · ' + (outcomes[result.outcome] ?? '未完赛') + ' · 按保留设置未入库。';
        } catch (error) {
          if (analyzedName === name) analysisStatus.textContent = error.message;
        } finally {
          retest.disabled = false;
        }
      });
      replays.append(retest);
    }
    for (const [label, course, available] of [
      ['从已验证封存派生', undefined, job.publication?.champion || job.publication?.fastest],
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

  function render(jobs, archiveRuns) {
    all = new Map(archiveRuns.map(job => [job.name, job]));
    for (const job of jobs) all.set(job.name, { ...all.get(job.name), ...job });
    const active = jobs.filter(activeTraining);
    get('training-active-count').textContent = active.length ? String(active.length) : '';
    const signature = JSON.stringify(active.map(job => [job.name, job.track, job.kart, job.status, job.progress, job.steps,
      job.targetRaces, job.completedRaces, job.sealedRaces, job.automatic, job.completedSegments, job.segmentProgress, job.bestEpisode,
      job.episodes?.at(-1), job.stepsPerSecond, job.courseDecisions, job.decisionsPerSecond,
      job.physicalStepsPerSecond, job.residentBytes]));
    if (signature === cardKey) return;
    cardKey = signature;
    const empty = get('current-jobs-empty');
    empty.hidden = active.length > 0;
    empty.textContent = '没有在运行或排队的任务。可以新建任务，或从历史任务接着练。';
    const focus = cards.contains(document.activeElement) ? document.activeElement.dataset.cardAction : undefined;
    cards.replaceChildren(...active.map(job => {
      const article = node('article', '', 'job-card');
      const header = node('div', '', 'job-card-header');
      const identity = node('div', '', 'job-card-identity');
      const text = node('div');
      text.append(node('h3', selectionTitle(job)), node('small', [job.name, courseTitle(job.course)].filter(Boolean).join(' · ')));
      identity.append(taskPhoto(job), text);
      const actions = node('div', '', 'actions');
      const badge = node('span', state[job.status], 'task-state');
      badge.dataset.state = job.status;
      const score = action('成绩分析', () => analyze(job.name));
      score.dataset.cardAction = job.name + ':analysis';
      const detail = action('任务详情', () => select(job));
      detail.dataset.cardAction = job.name + ':details';
      actions.append(badge, score, detail);
      if (canPauseTraining(job)) {
        const stop = action('暂停', async () => { stop.disabled = true; await pause(job.name); stop.disabled = false; });
        stop.dataset.cardAction = job.name + ':pause';
        actions.append(stop);
      }
      header.append(identity, actions);
      const segment = job.automatic ? automaticProgress(job) : null;
      const byRace = job.targetRaces > 0 || job.checkpointRaces > 0;
      const current = byRace ? job.completedRaces : job.progress;
      const target = byRace ? job.targetRaces : job.steps;
      const info = node('p', segment?.text ??
        [number.format(current) + (target ? ' / ' + number.format(target) : '') + (byRace ? ' 局' : ' 步'),
          job.stepsPerSecond == null ? '' : job.stepsPerSecond.toFixed(1) + ' 步/秒'].filter(Boolean).join(' · '), 'muted');
      article.append(header, info);
      if (segment?.target || target && !job.fixedInterval && !job.checkpointRaces) {
        const meter = node('progress');
        meter.max = segment?.target ?? target;
        meter.value = segment?.current ?? current;
        meter.setAttribute('aria-label', job.name + ' 的训练进度');
        article.append(meter);
      }
      const last = job.episodes?.at(-1);
      const metrics = node('dl', '', 'metrics');
      metrics.append(metric('最快完赛', raceClock(job.bestEpisode?.timeMs)),
        metric('最近一局', last?.outcome === 'finished' ? raceClock(last.timeMs) : outcomes[last?.outcome] ?? '—'));
      if (job.courseDecisions) metrics.append(metric('正式 / 练习决策',
        number.format(job.courseDecisions.formal) + ' / ' + number.format(job.courseDecisions.practice)),
      metric('封存', job.sealedSteps ? number.format(job.sealedSteps) + ' 步' : '待首批封存'));
      if (job.decisionsPerSecond != null) metrics.append(metric('采样吞吐',
        Math.round(job.decisionsPerSecond) + ' 决策/秒 · ' + Math.round(job.physicalStepsPerSecond) + ' 物理步/秒'),
      metric('训练进程内存', job.residentBytes ? (job.residentBytes / 2 ** 20).toFixed(0) + ' MiB' : '—'));
      article.append(metrics);
      return article;
    }));
    if (focus) [...cards.querySelectorAll('[data-card-action]')].find(button => button.dataset.cardAction === focus)?.focus({ preventScroll: true });
  }
  return { analyze, render };
}
