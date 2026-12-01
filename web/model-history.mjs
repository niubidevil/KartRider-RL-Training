import { clock, get, post, request } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';

const historical = { complete: '已完成', ended: '已结束', failed: '失败', paused: '已暂停', imported: '已导入' };
const states = { ...historical, queued: '等待执行', running: '训练中', pausing: '等待封存', evaluating: '评估中' };
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const node = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });
const button = (text, onclick) => Object.assign(node('button', text), { type: 'button', onclick });

export function watchGame({ run, id }) {
  dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: run ?? '', id } }));
}

function render(container, entries, selectedRecord) {
  const expanded = new Set([...container.querySelectorAll('details[data-history-id][open]')].map(item => item.dataset.historyId));
  if (!entries.length) {
    container.replaceChildren(node('p', '暂无符合条件的训练记录。'));
    return;
  }
  const wrap = Object.assign(node('div'), { className: 'table-wrap task-table-wrap history-table', tabIndex: 0 });
  wrap.setAttribute('aria-label', '训练记录列表');
  const table = node('table');
  const headings = ['模型', '地图 / 车型', '最佳完赛', '最近测跑', '训练量', '种子', '开始时间', '状态', '游戏记录'];
  const header = table.createTHead().insertRow();
  for (const text of headings) {
    header.append(Object.assign(node('th', text), { scope: 'col' }));
  }
  const body = table.createTBody();
  let selected;
  for (const entry of entries) {
    const row = body.insertRow();
    const identity = node('div', selectionTitle(entry));
    const image = node('img');
    image.src = '/api/track/photo?track=' + encodeURIComponent(entry.track ?? 'village_R01');
    image.alt = '';
    image.loading = 'lazy';
    image.onerror = () => { image.hidden = true; };
    identity.className = 'history-route';
    identity.prepend(image);
    row.insertCell().textContent = entry.label;
    row.insertCell().append(identity);
    for (const value of [clock(entry.best), entry.last?.outcome === 'finished' ? clock(entry.last.timeMs) : entry.last ? '未完赛' : '—',
      `${entry.steps} 步 · ${entry.races} 局${entry.trainingSeconds ? ` · 计划 ${Number((entry.trainingSeconds / 3600).toFixed(2))} 小时` : ''}`,
      entry.seed ?? '—', entry.start ? time.format(new Date(entry.start)) : '未记录',
      states[entry.status] ?? entry.status]) row.insertCell().textContent = value;

    const details = node('details');
    details.dataset.historyId = entry.id;
    const key = entry.records.some(game => game.id === selectedRecord);
    const summary = node('summary', `${entry.records.length} 条 · 详情`);
    details.append(summary);
    if (key) {
      details.open = true;
      selected = summary;
    } else details.open = expanded.has(entry.id);
    const notes = node('div');
    notes.append(node('p', `${entry.completeCount} / ${entry.evaluationCount} 场测跑完赛`));
    if (!entry.records.length && entry.completeCount) notes.append(node('p', '该次训练的回放已移出前十或未随旧档保存。'));
    if (entry.source) notes.append(node('p', [entry.source.run, entry.source.generation,
      entry.source.steps == null ? '' : '第 ' + entry.source.steps + ' 步'].filter(Boolean).join(' · ')));
    if (entry.checkpoints.length) notes.append(node('p', `封存 ${entry.checkpoints.map(checkpoint => checkpoint.steps + ' 步').join('、')}`));
    if (entry.imported) notes.append(node('p', '由模型 ZIP 导入'));
    const actions = Object.assign(node('div'), { className: 'actions' });
    for (const record of entry.records) actions.append(button(`观看第 ${record.rank} 名 · ${clock(record.durationMs)}`, () => {
      get('model-history-dialog').close();
      watchGame(record);
    }));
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
            get('model-history-dialog').close();
            watchGame({ run: entry.run, id: result.id });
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
    row.insertCell().append(details);
  }
  wrap.append(table);
  container.replaceChildren(wrap);
  if (selected) selected.focus();
}

export function initializeModelHistory() {
  const dialog = get('model-history-dialog');
  let modalRequest = 0;
  addEventListener('ppkdc-model-history', async ({ detail }) => {
    const sequence = ++modalRequest;
    const content = get('model-history-content');
    content.textContent = '正在读取训练历史。';
    get('model-history-label').textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await (await request(`/api/models/${encodeURIComponent(detail.id)}/history`)).json();
      if (sequence !== modalRequest || !dialog.open) return;
      get('model-history-label').textContent = data.label;
      render(content, data.history.map(item => ({ ...item, label: data.label })), detail.recordId);
    } catch (error) {
      if (sequence === modalRequest && dialog.open) content.textContent = error.message;
    }
  });
}
