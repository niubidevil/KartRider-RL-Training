import { get, raceClock as clock, post, request } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';
import { watchGame } from './model-history.mjs';

export const sourceLabel = (stage, id = '') => stage === 'reference' ? '参考按键'
  : stage === 'diagnostic' ? '模型重测' : id.startsWith('import~') && stage !== 'practice' ? '导入单局'
  : id.includes('~probe-') ? '阶段测跑' : ({
    training: '训练采样', evaluation: '模型评估', baseline: '规则基线', practice: '现场计时', import: '导入单局',
  })[stage] ?? '本机记录';

const standalone = '@standalone';
const node = (tag, text = '') => Object.assign(document.createElement(tag), { textContent: text });
const button = (text, onclick) => Object.assign(node('button', text), { type: 'button', onclick });

export async function importRaceFile(file) {
  if (file.size > 30_000_000) throw new Error('记录文件超过 30 MB。');
  const response = await request('/api/records', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: await file.text(),
  });
  return response.json();
}

export const discardNotice = count => count + ' 局未入库。只有通过验证并进入同赛制前十的完赛才会保存。';

export function initializeArchive() {
  const select = get('archive-model');
  const rows = get('archive-records');
  const notice = get('archive-status');
  const actionStatus = get('archive-action-status');
  const importButton = get('archive-record-import');
  const file = get('archive-import-file');
  const remove = get('archive-delete-model');
  const history = get('archive-history');
  const dialog = get('archive-confirm');
  const cancel = get('archive-confirm-cancel');
  const confirm = get('archive-confirm-delete');
  const dialogError = get('archive-confirm-error');
  const download = get('archive-export');
  const prev = get('archive-prev');
  const next = get('archive-next');
  let models = [];
  let signature;
  let statusKey;
  let page = 0;
  let sequence = 0;
  let visible = false;
  let pending;
  let displayed;

  const current = () => models.find(model => model.id === select.value);
  const openHistory = (id, recordId) => dispatchEvent(new CustomEvent('ppkdc-model-history', { detail: { id, recordId } }));

  function controls() {
    const item = current();
    history.disabled = !item;
    get('archive-model-menu').hidden = !item;
    download.hidden = !item?.exportRun;
    download.href = item?.exportRun ? '/api/models/' + encodeURIComponent(item.exportRun) : '';
    remove.disabled = !item || item.active;
    get('archive-delete-hint').textContent = item?.active ? '任务停止后可删除模型。' : '';
  }

  function ask(kind, id, label) {
    pending = { kind, id };
    get('archive-confirm-detail').textContent = label;
    dialogError.hidden = true;
    dialog.showModal();
  }

  async function load() {
    const serial = ++sequence;
    if (!select.value) {
      importButton.hidden = true;
      displayed = undefined;
      rows.replaceChildren();
      notice.textContent = '请选择模型查看游戏记录。';
      prev.hidden = next.hidden = true;
      return;
    }
    try {
      const query = new URLSearchParams({ offset: page, ...(select.value === standalone ? { standalone: '1' } : { model: select.value }) });
      const result = await (await request('/api/records?' + query)).json();
      if (serial !== sequence) return;
      if (!result.rows.length && page) { page = 0; return load(); }
      prev.hidden = next.hidden = result.total <= 100;
      prev.disabled = page === 0;
      next.disabled = result.next === null;
      notice.textContent = result.total ? `共 ${result.total} 场正式完赛`
        : select.value === standalone ? '暂无独立成绩。可以导入已完赛的单局记录。' : '首次正式完赛后，成绩将出现在这里。';
      importButton.hidden = select.value !== standalone || result.total > 0;
      const key = JSON.stringify([select.value, page, result.rows]);
      if (displayed === key) return;
      displayed = key;
      rows.replaceChildren(...result.rows.map(record => {
        const row = node('li');
        row.dataset.recordId = record.id;
        const text = node('div');
        const configuration = record.configuration;
        text.append(Object.assign(node('strong', clock(record.durationMs)), { className: 'result-time' }),
          node('strong', `第 ${record.rank} 名 · ${selectionTitle(configuration)}`),
          node('small', [configuration.laps && configuration.laps + ' 圈',
            configuration.raceMode === 'timed-practice' ? '独立计时' : '单人计时',

            sourceLabel(record.stage, record.id), new Date(record.timestamp).toLocaleString('zh-CN')].filter(Boolean).join(' · ')));
        const actions = Object.assign(node('div'), { className: 'actions' });
        const exportGame = Object.assign(node('a', '导出'), { href: '/api/records/' + record.id, download: record.id + '.json' });
        const play = button('播放回放', () => watchGame(record, play));
        play.className = 'primary';
        play.dataset.action = 'play';
        actions.append(play);
        if (record.modelId) {
          const source = button('来源训练', () => openHistory(record.modelId, record.id));
          source.dataset.action = 'history';
          actions.append(source);
        }
        const more = Object.assign(node('details'), { className: 'more-actions' });
        const options = node('div');
        options.append(exportGame, button('删除单局', () => ask('records', record.id, '删除这场 ' + clock(record.durationMs) + ' 的游戏记录？')),
          node('small', [configuration.gameRevision, record.raceProtocol?.id].filter(Boolean).join(' · ')));
        more.append(node('summary', '更多操作'), options);
        actions.append(more);
        row.append(text, actions);
        return row;
      }));
    } catch (error) {
      if (serial === sequence) notice.textContent = error.message;
    }
  }

  select.onchange = () => { page = 0; importButton.hidden = true; actionStatus.textContent = ''; controls(); void load(); };
  importButton.onclick = () => { if (!file.disabled) file.click(); };
  file.addEventListener('change', async () => {
    const item = file.files[0];
    if (!item || file.disabled) return;
    file.disabled = true;
    importButton.setAttribute('aria-disabled', 'true');
    actionStatus.textContent = '正在导入单局记录…';
    try {
      const { ids, discarded } = await importRaceFile(item);
      if (ids.length) dispatchEvent(new CustomEvent('ppkdc-archive-changed', { detail: { kind: 'import' } }));
      if (select.value !== standalone) return;
      actionStatus.textContent = [ids.length && '已导入 ' + ids.length + ' 局。', discarded && discardNotice(discarded)].filter(Boolean).join(' ');
      await load();
      if (!visible || select.value !== standalone || (document.activeElement !== document.body && document.activeElement !== importButton)) return;
      const play = ids.length && rows.querySelector('[data-record-id="' + CSS.escape(ids[0]) + '"] [data-action="play"]');
      (play || (importButton.hidden ? select : importButton)).focus();
    } catch (error) {
      if (select.value === standalone) actionStatus.textContent = error.message;
    } finally {
      file.value = '';
      file.disabled = false;
      importButton.removeAttribute('aria-disabled');
    }
  });
  history.onclick = () => openHistory(select.value);
  remove.onclick = () => {
    const item = current();
    if (item) ask('models', item.id, `删除「${item.label}」及其全部训练、检查点和游戏记录？`);
  };
  prev.onclick = () => { page = Math.max(0, page - 100); void load(); };
  next.onclick = () => { page += 100; void load(); };
  cancel.onclick = () => dialog.close();
  dialog.addEventListener('cancel', event => { if (confirm.disabled) event.preventDefault(); });
  confirm.onclick = async () => {
    if (!pending) return;
    const { kind, id } = pending;
    cancel.disabled = confirm.disabled = true;
    dialogError.hidden = true;
    try {
      await post('/api/' + kind + '/remove', { id });
      if (kind === 'models') {
        select.querySelectorAll('option').forEach(option => { if (option.value === id) option.remove(); });
        models = models.filter(model => model.id !== id);
        controls();
      }
      dialog.close();
      pending = undefined;
      actionStatus.textContent = kind === 'models' ? '模型及关联数据已删除。' : '游戏记录已删除。';
      dispatchEvent(new CustomEvent('ppkdc-archive-changed', { detail: { kind, id } }));
      await load();
    } catch (error) {
      dialogError.textContent = error.message;
      dialogError.hidden = false;
    } finally {
      cancel.disabled = confirm.disabled = false;
    }
  };

  addEventListener('ppkdc-archive-status', ({ detail }) => {
    models = detail.models;
    const names = JSON.stringify(models.map(({ id, label }) => [id, label]));
    if (names !== signature) {
      const keep = select.value;
      select.replaceChildren(new Option('选择模型', ''), ...models.map(item => new Option(item.label, item.id)),
        new Option('独立导入的记录', standalone));
      select.value = keep === standalone || models.some(item => item.id === keep) ? keep : models[0]?.id ?? standalone;
      page = 0;
      signature = names;
    }
    const key = JSON.stringify([select.value, detail.recordRevision, detail.jobs.map(job => [job.name, job.status, job.sealedSteps])]);
    if (key !== statusKey && visible) void load();
    statusKey = key;
    controls();
  });
  addEventListener('ppkdc-page', ({ detail }) => {
    visible = detail === 'data';
    if (visible) void load();
  });
}
