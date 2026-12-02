import { raceClock as clock, get, post, request } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';

const historical = { complete: '已完成', ended: '已结束', failed: '失败', paused: '已暂停', imported: '已导入' };
const states = { ...historical, queued: '等待执行', running: '训练中', pausing: '等待封存', evaluating: '评估中' };
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const node = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });
const button = (text, onclick) => Object.assign(node('button', text), { type: 'button', onclick });

export function watchGame({ run, id }, trigger) {
  dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: run ?? '', id, trigger } }));
}

function playButton(record) {
  const play = button(`播放第 ${record.rank} 名 · ${clock(record.durationMs)}`, () => watchGame(record, play));
  play.dataset.action = 'play-' + record.id;
  return play;
}

function render(container, entries, selectedRecord, restoring) {
  if (!entries.length) {
    container.replaceChildren(node('p', '暂无符合条件的训练记录。'));
    return;
  }
  const list = Object.assign(node('ul'), { className: 'model-history-list' });
  list.setAttribute('aria-label', '训练记录');
  let selected;
  for (const entry of entries) {
    const row = node('li');
    row.dataset.historyId = entry.id;
    const head = Object.assign(node('div'), { className: 'model-history-summary' });
    const identity = Object.assign(node('div'), { className: 'history-route' });
    const image = node('img');
    image.src = '/api/track/photo?track=' + encodeURIComponent(entry.track ?? 'village_R01');
    image.alt = '';
    image.loading = 'lazy';
    image.onerror = () => { image.hidden = true; };
    const title = node('div');
    title.append(node('strong', selectionTitle(entry)), node('small', [
      states[entry.status] ?? entry.status, entry.start ? time.format(new Date(entry.start)) : '开始时间未记录',
    ].join(' · ')));
    identity.append(image, title);
    const score = node('div');
    score.append(node('small', '最佳完赛'), Object.assign(node('strong', clock(entry.best)), { className: 'history-best' }));
    head.append(identity, score);
    const match = entry.records.find(record => record.id === selectedRecord);
    const featured = match ?? entry.records[0];
    if (featured) {
      const play = playButton(featured);
      play.className = 'primary';
      head.append(play);
      if (match) selected = play;
    }

    const details = node('details');
    details.dataset.historyId = entry.id;
    details.append(node('summary', `训练详情 · ${entry.records.length} 条游戏记录`));
    details.open = !restoring && Boolean(match);
    const notes = node('div');
    const metrics = node('dl');
    for (const [label, value] of [
      ['最近测跑', entry.last?.outcome === 'finished' ? clock(entry.last.timeMs) : entry.last ? '未完赛' : '—'],
      ['训练量', `${entry.steps} 步 · ${entry.races} 局${entry.trainingSeconds ? ` · 计划 ${Number((entry.trainingSeconds / 3600).toFixed(2))} 小时` : ''}`],
      ['种子', entry.seed ?? '未记录'],
    ]) metrics.append(node('dt', label), node('dd', value));
    notes.append(metrics);
    notes.append(node('p', `${entry.completeCount} / ${entry.evaluationCount} 场测跑完赛`));
    if (!entry.records.length && entry.completeCount) notes.append(node('p', '该次训练的回放已移出前十或未随旧档保存。'));
    if (entry.source) notes.append(node('p', [entry.source.run, entry.source.generation,
      entry.source.steps == null ? '' : '第 ' + entry.source.steps + ' 步'].filter(Boolean).join(' · ')));
    if (entry.checkpoints.length) notes.append(node('p', `封存 ${entry.checkpoints.map(checkpoint => checkpoint.steps + ' 步').join('、')}`));
    if (entry.imported) notes.append(node('p', '由模型 ZIP 导入'));
    const actions = Object.assign(node('div'), { className: 'actions' });
    for (const record of entry.records) if (record !== featured) actions.append(playButton(record));
    if (entry.canResume) actions.append(button('接着练', () => {
      get('model-history-dialog').close();
      dispatchEvent(new CustomEvent('ppkdc-history-job', { detail: { run: entry.run, resume: true } }));
    }));
    if (entry.canAnalyze) {
      const task = button('任务详情', () => {
        get('model-history-dialog').close();
        dispatchEvent(new CustomEvent('ppkdc-history-job', { detail: { run: entry.run } }));
      });
      task.setAttribute('aria-label', '查看任务 ' + entry.run);
      actions.append(task, button('任务成绩分析', () => {
        get('model-history-dialog').close();
        dispatchEvent(new CustomEvent('ppkdc-history-analysis', { detail: entry.run }));
      }));
    }
    const checkpoint = entry.checkpoints.at(-1);
    if (entry.hasPolicy && checkpoint) {
      const status = node('p');
      status.setAttribute('role', 'status');
      const retest = button('重测此封存', async () => {
        retest.disabled = true;
        status.textContent = '正在按赛道规则重测。';
        try {
          const result = await post('/api/records/retest', { run: entry.run, generation: checkpoint.generation });
          status.textContent = result.id ? '重测完成。' : '重测完成，未进入同赛制前十。';
          if (result.id && retest.isConnected && (!retest.closest('dialog') || get('model-history-dialog').open)) {
            watchGame({ run: entry.run, id: result.id }, retest);
          }
        } catch (error) { status.textContent = error.message; }
        finally { retest.disabled = false; }
      });
      actions.append(retest, status);
    }
    notes.append(actions);
    const settings = node('details');
    settings.append(node('summary', '当时训练参数'));
    settings.append(node('pre', entry.settings ? JSON.stringify({ learningRate: entry.learningRate, ...entry.settings }, null, 2) : '未记录'));
    notes.append(settings);
    details.append(notes);
    row.append(head, details);
    list.append(row);
  }
  container.replaceChildren(list);
  if (selected && !restoring) selected.focus();
}

export function initializeModelHistory() {
  const dialog = get('model-history-dialog');
  let modalRequest = 0;
  addEventListener('ppkdc-model-history', async ({ detail }) => {
    const sequence = ++modalRequest;
    dialog.dataset.modelId = detail.id;
    dialog.dataset.sourceRecord = detail.recordId ?? '';
    const content = get('model-history-content');
    content.textContent = '正在读取训练历史。';
    get('model-history-label').textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await (await request(`/api/models/${encodeURIComponent(detail.id)}/history`)).json();
      if (sequence !== modalRequest || !dialog.open) return;
      get('model-history-label').textContent = data.label;
      render(content, data.history, detail.recordId, detail.restoring);
    } catch (error) {
      if (sequence === modalRequest && dialog.open) content.textContent = error.message;
    }
  });
}
