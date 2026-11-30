import { clock, get, request } from './shared.mjs';
import { selectRace, selectionTitle } from './race-selection.mjs';
import { reviewRecord } from './race-view.mjs';

export function initializeRaceRecords() {
  const select = get('race-record');
  const file = get('record-import');
  const status = get('scene-status');
  const action = get('play-3d');
  const analysis = get('review-2d');
  const download = get('record-export');
  const labels = { finished: '完赛', stalled: '停滞', timeout: '超时', incomplete: '未完赛', unverified: '来源成绩' };
  let offset = 0;
  let activeRun = '';
  let serial = 0;
  let records = [];

  function showSelection() {
    const row = records.find(item => item.id === select.value);
    action.disabled = !row || Boolean(row.error);
    analysis.disabled = action.disabled;
    download.hidden = action.disabled;
    if (!row) return;
    status.textContent = row.error ?? selectionTitle(row.configuration) + ' · ' +
      (row.configuration.laps ?? '未知') + ' 圈 · ' + clock(row.durationMs) + ' · ' + labels[row.outcome];
    download.href = '/api/records/' + row.id;
    download.download = 'ppkdc-' + row.id.replaceAll('~', '-') + '.json';
  }

  async function load(keep = select.value) {
    const stamp = ++serial;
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
        new Option(row.error ? '无法读取 · ' + row.id : (row.run ?? (row.stage === 'reference' ? '参考文件' : '分享记录')) +
          ' · ' + selectionTitle(row.configuration) + ' · ' + clock(row.durationMs), row.id)));
      select.value = records.some(row => row.id === keep) ? keep : '';
      get('records-prev').disabled = offset === 0;
      get('records-next').disabled = result.next === null;
      get('record-count').textContent = activeRun ? activeRun + ' · ' + result.total + ' 局' : result.total + ' 局';
      if (!select.value) status.textContent = records.length ? '选择一局以查看记录。' : '这个任务没有可回放的按键记录。';
      showSelection();
    } catch (error) {
      if (serial === stamp) status.textContent = error.message;
    }
  }

  get('refresh-records').addEventListener('click', () => { activeRun = ''; offset = 0; void load(); });
  get('records-prev').addEventListener('click', () => { offset = Math.max(0, offset - 100); void load(''); });
  get('records-next').addEventListener('click', () => { offset += 100; void load(''); });
  select.addEventListener('change', showSelection);
  file.addEventListener('change', async () => {
    const item = file.files[0];
    if (!item) return;
    try {
      if (item.size > 30_000_000) throw new Error('记录文件超过 30 MB。');
      const response = await request('/api/records', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: await item.text(),
      });
      const { ids } = await response.json();
      offset = 0;
      activeRun = '';
      await load(ids[0]);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      file.value = '';
    }
  });
  async function play(in3d) {
    const wanted = select.value;
    action.disabled = true;
    analysis.disabled = true;
    try {
      const data = await (await request('/api/records/' + wanted)).json();
      if (select.value !== wanted) return;
      if (in3d) {
        dispatchEvent(new CustomEvent('ppkdc-live-record', { detail: data }));
        return;
      }
      await selectRace(data.configuration);
      if (select.value !== wanted) return;
      if (!reviewRecord) throw new Error('赛道未加载。');
      await reviewRecord(data, data.stage === 'reference');
      get('replay').open = true;
      get('track-heading').scrollIntoView({ block: 'start' });
    } catch (error) {
      status.textContent = error.message;
    } finally {
      action.disabled = !select.value;
      analysis.disabled = action.disabled;
    }
  }
  action.addEventListener('click', () => void play(true));
  analysis.addEventListener('click', () => void play(false));
  addEventListener('ppkdc-page', event => {
    if (event.detail === 'live' && !records.length) void load();
  });
  addEventListener('ppkdc-record-run', event => {
    activeRun = event.detail.run ?? event.detail;
    offset = 0;
    location.hash = 'live';
    void load(event.detail.id ?? '');
  });
}
