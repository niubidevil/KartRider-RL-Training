import { get, post, request } from './shared.mjs';
import { selectionTitle } from './race-selection.mjs';
import { schema } from '../web-sim/training-settings.mjs';

function showChecks(report) {
  get('environment-status').textContent = report.machine + ' · ' + report.cpus + ' 逻辑核';
  const rows = report.checks.map(check => {
    const row = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = (check.ready === null ? '可选' : check.ready ? '通过' : '待修复') + ' · ' + check.name;
    row.append(title, ' · ' + check.detail);
    if (!check.ready && check.repair) row.append(' · ' + check.repair);
    return row;
  });
  get('environment-checks').replaceChildren(...rows);
}

export function initializeTools() {
  let detecting = false;
  let livePolling;
  const liveWindow = get('live-window');
  let liveKey = '';
  async function detectLiveClient() {
    if (detecting) return;
    detecting = true;
    const message = get('live-status');
    try {
      const result = await (await request('/api/live/client')).json();
      const matchKey = JSON.stringify(result.confirmed.map(({ id, title }) => [id, title]));
      if (matchKey !== liveKey) {
        const previous = liveWindow.value;
        liveWindow.replaceChildren(new Option('选择窗口', ''), ...result.confirmed.map(window =>
          new Option(window.title + ' · ' + window.executable + ' · ' + window.id.split(':')[0], window.id)));
        liveWindow.value = result.selected?.id ?? (result.confirmed.some(window => window.id === previous) ? previous : '');
        liveKey = matchKey;
      }
      get('live-choice').hidden = result.status !== 'ambiguous';
      const selected = result.confirmed.find(window => window.id === liveWindow.value);
      const statusMessages = {
        detected: '已自动识别游戏窗口。', ambiguous: selected ? '已选中游戏窗口。' : '发现多个游戏窗口，请选择一个。',
        pending: '已发现游戏进程，等待可用的主窗口。',
        'not-found': '未识别到跑跑卡丁车客户端窗口。', unsupported: '实机窗口检测需要 Windows。',
      };
      const rows = [
        ...result.confirmed.map(window => ({ ...window, note: '' })),
        ...(result.pending ?? []).map(window => ({ ...window, note: window.responding ? ' · 启动或较小窗口' : ' · 窗口无响应' })),
        ...result.unverified.map(window => ({ ...window, note: ' · 标题候选，待确认客户端进程名' })),
      ];
      const detail = statusMessages[result.status] + (selected?.minimized ? '窗口当前已最小化。' : '');
      if (message.textContent !== detail) message.textContent = detail;
      get('live-clients').replaceChildren(...rows.map(window => {
        const row = document.createElement('li');
        row.textContent = window.title + ' · ' + (window.executable || '进程名称不可读') + ' · ' +
          window.width + ' × ' + window.height + window.note;
        return row;
      }));
    } catch (error) {
      if (message.textContent !== error.message) message.textContent = error.message;
      get('live-choice').hidden = true;
      get('live-clients').replaceChildren();
    } finally {
      detecting = false;
    }
  }
  get('detect-live').addEventListener('click', () => {
    void detectLiveClient();
    if (livePolling) return;
    livePolling = setInterval(() => { if (!document.hidden) void detectLiveClient(); }, 4_000);
  });
  liveWindow.addEventListener('change', detectLiveClient);

  async function refreshTuning() {
    try {
      const data = await (await request('/api/tuning')).json();
      get('tuning-status').textContent = data.provider ? '上次选择的提供方 · ' + data.provider : '暂无已选择的提供方。';
      get('tuning-providers').replaceChildren(...data.providers.map(item => {
        const row = document.createElement('li');
        row.textContent = item.id + ' · ' + item.model;
        return row;
      }));
      const p = data.proposal;
      get('proposal').textContent = p ? [
        selectionTitle(p), schema[p.parameter]?.label ?? '学习率', p.hypothesis, p.evidence,
      ].filter(Boolean).join('\n') : '';
      get('tuning-log').textContent = [...(data.pairs ?? []), ...(data.events ?? [])]
        .map(item => JSON.stringify(item)).join('\n');
    } catch (error) {
      get('tuning-status').textContent = error.message;
    }
  }
  void refreshTuning();

  get('doctor').addEventListener('click', async () => {
    get('doctor').disabled = true;
    get('environment-status').textContent = '正在运行本机环境自检。';
    try {
      showChecks(await (await request('/api/environment')).json());
    } catch (error) {
      get('environment-status').textContent = error.message;
    } finally {
      get('doctor').disabled = false;
    }
  });

  get('export').addEventListener('click', async () => {
    get('export').disabled = true;
    get('migration-status').textContent = '正在生成快照和校验哈希。';
    get('download').hidden = true;
    try {
      const result = await post('/api/migration/export', {});
      get('migration-status').textContent = '快照已通过校验 · ' + result.files + ' 个文件，含在线恢复清单。';
      get('download').href = result.url;
      get('download').hidden = false;
    } catch (error) {
      get('migration-status').textContent = error.message;
    } finally {
      get('export').disabled = false;
    }
  });
  get('import-file').addEventListener('change', () => { get('restore').disabled = true; });
  for (const action of ['preview', 'restore']) {
    get(action).addEventListener('click', async () => {
      const file = get('import-file').files[0];
      if (!file) {
        get('migration-status').textContent = '先选择导出的 ZIP 包。';
        return;
      }
      get('preview').disabled = true;
      get('restore').disabled = true;
      get('migration-status').textContent = action === 'preview' ? '正在核对迁移包完整性。' : '正在创建独立工作目录。';
      try {
        const result = await (await request('/api/migration/' + action, {
          method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file,
        })).json();
        get('migration-status').textContent = action === 'preview'
          ? result.files + ' 个文件校验通过。可恢复到独立目录。'
          : '已恢复到 ' + result.target + '。在新目录按下载清单准备并校验环境。';
        get('restore').disabled = action !== 'preview' || get('import-file').files[0] !== file;
      } catch (error) {
        get('migration-status').textContent = error.message;
      } finally {
        get('preview').disabled = false;
      }
    });
  }

  async function poll() {
    await refreshTuning();
    setTimeout(poll, 2500);
  }
  void poll();
}
