import { currentLiveMode, enterLive } from './live-workspace.mjs';
import { selectionTitle } from './race-selection.mjs';
import { discardNotice, importRaceFile, sourceLabel } from './archive-view.mjs';
import { raceClock, get, request } from './shared.mjs';
import { originalPhysics } from '../web-sim/recording-format.mjs';
import { techniqueScores } from './technique-view.mjs';

export function initializeRaceRecords() {
  const select = get('race-record');
  const file = get('record-import');
  const status = get('scene-status');
  const action = get('play-3d');
  const download = get('record-export');
  const analysis = get('record-techniques');
  const analysisPanel = get('record-technique-panel');
  const analysisStatus = get('record-technique-status');
  const analysisExport = get('record-technique-export');
  const analysisScores = get('record-technique-scores');
  const labels = { finished: '完赛', stalled: '停滞', timeout: '超时', incomplete: '未完赛', unverified: '待核对', 'drill-clear': '练习完成' };
  let offset = 0;
  let activeRun = '';
  let serial = 0;
  let loading = false;
  let records = [];
  let analysisRequest;

  function showSelection() {
    const row = records.find(item => item.id === select.value);
    action.disabled = !row?.configuration || Boolean(row.error);
    analysisRequest?.abort();
    analysis.disabled = action.disabled;
    analysisPanel.hidden = true;
    download.hidden = action.disabled;
    if (!row) return;
    if (!row.configuration) { status.textContent = row.error ?? '记录缺少赛道或车型信息，请从来源训练重测封存。'; return; }
    const physics = row.raceProtocol?.definition?.physics === originalPhysics ? '原车物理' : '旧夹具物理';
    const origin = row.importInfo?.source === 'kartsim-train-reference' ? 'KartSim-Train 参考 · '
      : row.importInfo?.source === 'unknown' ? '来源待核对 · ' : '';
    const practice = row.configuration?.practice ? ' · 练习起点第 ' + row.configuration.practice.section + ' 段' : '';
    status.textContent = row.error ?? selectionTitle(row.configuration) + ' · ' +
      (row.configuration.laps ?? '未知') + ' 圈 · 物理 ' + raceClock(row.durationMs) + ' · ' + labels[row.outcome] + ' · ' + origin + physics + practice;
    download.href = '/api/records/' + row.id;
    download.download = 'ppkdc-' + row.id.replaceAll('~', '-') + '.json';
  }

  async function load(keep = select.value, autoplay = false) {
    const stamp = ++serial;
    loading = true;
    try {
      const query = new URLSearchParams({ offset: String(offset), ...(activeRun ? { run: activeRun } : {}) });
      const result = await (await request('/api/records?' + query)).json();
      if (serial !== stamp) return;
      records = result.rows;
      if (keep && !records.some(row => row.id === keep)) {
        const data = await (await request('/api/records/' + keep)).json();
        if (serial !== stamp) return;
        records = [{ ...data, id: keep, run: activeRun }, ...records];
      }
      select.replaceChildren(new Option(records.length ? '选择一局' : '暂无记录', ''), ...records.map(row =>
        new Option(row.error || !row.configuration ? '无法读取 · ' + row.id : (row.run ?? (row.stage === 'reference' ? '参考文件' : '分享记录')) +
          ' · ' + selectionTitle(row.configuration) + ' · ' + sourceLabel(row.stage, row.id) + ' · ' + raceClock(row.durationMs), row.id)));
      select.value = records.some(row => row.id === keep) ? keep : '';
      get('records-prev').disabled = offset === 0;
      get('records-next').disabled = result.next === null;
      get('refresh-records').hidden = !activeRun;
      get('records-prev').hidden = get('records-next').hidden = result.total <= 100;
      get('record-count').textContent = activeRun ? activeRun + ' · ' + result.total + ' 局' : result.total + ' 局';
      if (!select.value) status.textContent = records.length ? '选择一局以查看记录。' : '这个任务没有可回放的按键记录。';
      showSelection();
      if (autoplay && !action.disabled && select.value === keep) await play(stamp);
    } catch (error) {
      if (serial === stamp) status.textContent = error.message;
    } finally {
      if (serial === stamp) loading = false;
    }
  }

  get('refresh-records').addEventListener('click', () => { activeRun = ''; offset = 0; void load(); });
  get('records-prev').addEventListener('click', () => { offset = Math.max(0, offset - 100); void load(''); });
  get('records-next').addEventListener('click', () => { offset += 100; void load(''); });
  select.addEventListener('change', () => { serial++; loading = false; showSelection(); });
  file.addEventListener('change', async () => {
    const item = file.files[0];
    if (!item) return;
    try {
      const { ids, discarded } = await importRaceFile(item);
      offset = 0;
      activeRun = '';
      await load(ids[0] ?? '');
      if (discarded) status.textContent = discardNotice(discarded);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      file.value = '';
    }
  });
  async function play(stamp = ++serial) {
    const wanted = select.value;
    action.disabled = true;
    try {
      const data = await (await request('/api/records/' + wanted)).json();
      if (stamp !== serial || select.value !== wanted || location.hash !== '#live' || currentLiveMode() !== 'record') return;
      dispatchEvent(new CustomEvent('ppkdc-live-record', { detail: data }));
    } catch (error) {
      if (stamp === serial) status.textContent = error.message;
    } finally {
      if (stamp === serial) action.disabled = !select.value;
    }
  }
  action.addEventListener('click', () => void play());
  analysis.addEventListener('click', async () => {
    analysisRequest?.abort();
    const pending = new AbortController();
    analysisRequest = pending;
    const path = '/api/records/' + encodeURIComponent(select.value) + '/techniques';
    analysis.disabled = true;
    analysisPanel.hidden = false;
    analysisStatus.textContent = '正在按原图车和按键复跑。';
    analysisScores.replaceChildren();
    analysisExport.hidden = true;
    try {
      const result = await (await request(path, { signal: pending.signal })).json();
      if (pending.signal.aborted) return;
      analysisScores.replaceChildren(techniqueScores(result));
      analysisStatus.textContent = '驾驶评测 · 24 项指标';
      analysisExport.href = path + '?format=csv';
      analysisExport.hidden = false;
    } catch (error) {
      if (!pending.signal.aborted) analysisStatus.textContent = error.message;
    } finally {
      if (!pending.signal.aborted) analysis.disabled = false;
    }
  });
  addEventListener('ppkdc-page', event => {
    if (event.detail === 'live' && !records.length && !loading) void load();
    if (event.detail !== 'live') { serial++; loading = false; showSelection(); }
  });
  addEventListener('ppkdc-archive-changed', ({ detail }) => {
    if (detail.kind === 'models') {
      if (activeRun === detail.id) { activeRun = ''; offset = 0; }
      if (select.value.startsWith('local~' + detail.id + '~') || select.value.startsWith('legacy~' + detail.id + '~')) select.value = '';
    } else if (detail.kind === 'records' && (!detail.id || select.value === detail.id)) select.value = '';
    records = [];
    if (document.documentElement.dataset.page === 'live') void load();
  });
  addEventListener('ppkdc-live-mode-change', () => { serial++; loading = false; showSelection(); });
  addEventListener('ppkdc-record-run', event => {
    activeRun = event.detail.run ?? event.detail;
    offset = 0;
    enterLive('record', event.detail.trigger);
    void load(event.detail.id ?? '', Boolean(event.detail.id) && event.detail.autoplay !== false);
  });
}
