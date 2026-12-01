import { get, clock, post, request } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';
import { courseTitle } from './workbench.mjs';

export const sourceLabel = (stage, id = '') => stage === 'reference' ? '参考按键'
  : stage === 'diagnostic' ? '模型重测' : id.startsWith('import~') && stage !== 'practice' ? '导入单局'
  : id.includes('~probe-') ? '阶段测跑' : ({
  training: '训练采样', evaluation: '模型评估', baseline: '规则基线', practice: '现场练习', import: '导入单局',
})[stage] ?? '本机记录';

export function initializeArchive() {
  const model = get('archive-model');
  const rows = get('archive-records');
  const notice = get('archive-status');
  const actionStatus = get('archive-action-status');
  const remove = get('archive-delete-model');
  const removalHint = get('archive-delete-hint');
  const dialog = get('archive-confirm');
  const cancel = get('archive-confirm-cancel');
  const confirmDelete = get('archive-confirm-delete');
  const dialogError = get('archive-confirm-error');
  const retentionLimit = get('retention-limit');
  const retentionFinished = get('retention-finished');
  const retentionSave = get('retention-save');
  const retentionStatus = get('retention-status');
  const download = get('archive-export');
  const prev = get('archive-prev');
  const next = get('archive-next');
  const track = get('data-track');
  const kart = get('data-kart');
  let models = new Map();
  let signature = '';
  let offset = 0;
  let stamp = 0;
  let selectedState = '';
  let visible = false;
  let pending;
  let retention;
  let recordRevision;
  const node = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

  function controls() {
    const item = models.get(model.value);
    download.hidden = !item?.recoverable;
    download.href = '/api/models/' + encodeURIComponent(model.value);
    const active = ['queued', 'running', 'evaluating', 'pausing'].includes(item?.status);
    const hasModel = item?.hasModel || item?.hasPolicy || item?.recoverable;
    remove.disabled = !item || active;
    removalHint.textContent = !item ? '选择模型后可删除。' : active
      ? '任务停止后可删除模型。' : !hasModel ? '训练历史' : '';
  }
  function filterModels(keep = model.value) {
    const options = [...models.values()].filter(item => (!track.value || (item.track ?? 'village_R01') === track.value) &&
      (!kart.value || String(item.kart ?? 373) === kart.value));
    options.sort((a, b) => b.name.localeCompare(a.name));
    model.replaceChildren(new Option('全部单局记录', ''), ...options.map(item =>
      new Option([selectionTitle(item), item.name, courseTitle(item.course)].filter(Boolean).join(' · '), item.name)));
    model.value = options.some(item => item.name === keep) ? keep : '';
  }

  async function load() {
    const current = ++stamp;
    const params = new URLSearchParams({ offset, ...(model.value ? { run: model.value } : {}) });
    try {
      const page = await (await request('/api/records?' + params)).json();
      if (current !== stamp) return;
      if (!page.rows.length && offset) { offset = 0; return load(); }
      notice.textContent = page.total ? '保留 ' + page.total + ' 条单局记录' : '暂无单局记录。';
      const counts = models.get(model.value);
      if (counts?.evaluationCount !== undefined) notice.textContent += ' · 最近一次评估跑了 ' + counts.evaluationCount +
        ' 局模型、' + counts.baselineCount + ' 局基线';
      prev.disabled = offset === 0;
      next.disabled = page.next === null;
      rows.replaceChildren(...page.rows.map(record => {
        const row = node('li', '');
        const text = node('div', '');
        text.append(node('strong', record.error ? record.id : selectionTitle(record.configuration)),
          node('small', record.error ?? [sourceLabel(record.stage, record.id), clock(record.durationMs),
            record.outcome === 'finished' ? '完赛' : '未完赛', record.steps != null && '第 ' + record.steps + ' 步'].filter(Boolean).join(' · ')));
        const actions = node('div', '');
        actions.className = 'actions';
        if (!record.error) {
          const watch = node('button', '观看');
          watch.onclick = () => dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: record.run ?? '', id: record.id } }));
          const exportRecord = node('a', '导出');
          exportRecord.href = '/api/records/' + record.id;
          exportRecord.download = record.id + '.json';
          actions.append(watch, exportRecord);
        }
        const erase = node('button', '删除单局');
        erase.onclick = () => {
          const description = [text.firstChild.textContent, !record.error && sourceLabel(record.stage, record.id),
            !record.error && clock(record.durationMs)].filter(Boolean).join(' · ');
          ask('records', record.id, '删除单局「' + description + '」？');
        };
        actions.append(erase);
        row.append(text, actions);
        return row;
      }));
    } catch (error) {
      if (current === stamp) notice.textContent = error.message;
    }
  }

  function ask(kind, id, message) {
    pending = { kind, id };
    const label = kind === 'retention' ? '确认保存并清理' : '确认删除';
    get('archive-confirm-title').textContent = label;
    confirmDelete.textContent = label;
    get('archive-confirm-detail').textContent = message;
    dialogError.hidden = true;
    dialog.showModal();
  }
  cancel.onclick = () => dialog.close();
  dialog.addEventListener('cancel', event => { if (confirmDelete.disabled) event.preventDefault(); });

  function showRetention(settings) {
    retention = settings;
    retentionLimit.value = settings.maxRecords ?? '';
    retentionFinished.checked = settings.finishedOnly;
    retentionSave.disabled = false;
  }
  async function saveRetention(settings) {
    retentionSave.disabled = true;
    try {
      const result = await post('/api/records/retention', settings);
      showRetention(result);
      retentionStatus.textContent = result.cleanupError ? '设置已保存，清理未完成，服务将重试。' :
        result.removed ? '设置已保存，已清理 ' + result.removed + ' 条单局记录。' : '设置已保存。';
      offset = 0;
      dispatchEvent(new CustomEvent('ppkdc-archive-changed', { detail: { kind: 'records' } }));
      await load();
    } finally { retentionSave.disabled = false; }
  }
  get('archive-retention').onsubmit = async event => {
    event.preventDefault();
    const settings = { maxRecords: retentionLimit.value === '' ? null : retentionLimit.valueAsNumber,
      finishedOnly: retentionFinished.checked };
    const tighter = settings.finishedOnly && !retention.finishedOnly || settings.maxRecords !== null &&
      (retention.maxRecords === null || settings.maxRecords < retention.maxRecords);
    if (tighter) {
      ask('retention', settings, '保存后会删除全库中不符合新规则的单局回放，并自动清理后续记录。');
      return;
    }
    try { await saveRetention(settings); } catch (error) { retentionStatus.textContent = error.message; }
  };
  confirmDelete.onclick = async () => {
    if (!pending) return;
    const { kind, id } = pending;
    cancel.disabled = confirmDelete.disabled = true;
    dialogError.hidden = true;
    try {
      if (kind === 'retention') {
        await saveRetention(id);
        dialog.close();
        pending = undefined;
        return;
      }
      await post('/api/' + kind + '/remove', { id });
      if (kind === 'models') {
        models.delete(id);
        filterModels();
        offset = 0;
      }
      controls();
      dialog.close();
      pending = undefined;
      actionStatus.textContent = kind === 'models' ? '模型及关联数据已删除。' : '单局记录已删除。';
      dispatchEvent(new CustomEvent('ppkdc-archive-changed', { detail: { kind, id } }));
      await load();
    } catch (error) {
      dialogError.textContent = error.message;
      dialogError.hidden = false;
    } finally { cancel.disabled = confirmDelete.disabled = false; }
  };
  remove.onclick = () => {
    if (model.value) ask('models', model.value, '删除「' + model.value + '」的模型、训练任务、日志和单局记录？');
  };
  model.onchange = () => { offset = 0; actionStatus.textContent = ''; controls(); void load(); };
  for (const filter of [track, kart]) filter.addEventListener('change', () => { filterModels(); model.onchange(); });
  addEventListener('ppkdc-archive-model', ({ detail }) => {
    if (!models.has(detail)) return;
    track.value = kart.value = '';
    filterModels(detail);
    location.hash = 'data';
    model.onchange();
  });
  prev.onclick = () => { offset = Math.max(0, offset - 100); void load(); };
  next.onclick = () => { offset += 100; void load(); };
  addEventListener('ppkdc-archive-status', ({ detail: { jobs, archiveRuns, recordRevision: currentRevision } }) => {
    models = new Map(archiveRuns.map(item => [item.name, item]));
    for (const item of jobs.filter(job => !job.remote)) models.set(item.name, { ...models.get(item.name), ...item });
    const names = [...models.keys()].sort().reverse();
    if (names.join(',') !== signature) {
      signature = names.join(',');
      filterModels();
      if (visible) void load();
    }
    const current = models.get(model.value);
    const state = JSON.stringify([current?.name, current?.status, current?.episodes?.at(-1)?.raceRecord,
      current?.periodic?.at(-1)?.steps, current?.evaluationCount]);
    if (state !== selectedState) {
      selectedState = state;
      if (visible) void load();
    }
    if (recordRevision !== currentRevision) {
      recordRevision = currentRevision;
      if (visible) void load();
    }
    controls();
  });
  addEventListener('ppkdc-page', ({ detail }) => {
    visible = detail === 'data';
    if (!visible) return;
    void load();
    if (!retention) void request('/api/records/retention').then(response => response.json()).then(showRetention)
      .catch(error => { retentionStatus.textContent = error.message; });
  });
}
