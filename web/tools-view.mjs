import { get, post, request } from './shared.mjs';

function showChecks(report) {
  get('environment-status').textContent = report.machine + ' · ' + report.cpus + ' 逻辑核 · ' + (report.readiness.ready ? '可开始训练' : '训练待修复') + ' · 检测于 ' + new Date(report.readiness.checkedAt).toLocaleTimeString('zh-CN');
  const failures = [], others = [];
  const repair = get('environment-repair');
  get('setup-copy-status').textContent = '';
  for (const check of report.checks) {
    const row = document.createElement('li');
    row.dataset.ready = String(check.ready);
    const title = document.createElement('strong');
    title.textContent = (check.ready === null ? '可选' : check.ready ? '通过' : '待修复') + ' · ' + check.name;
    row.append(title, ' · ' + check.detail);
    if (check.ready === false) {
      row.tabIndex = -1;
      if (!failures.length) row.append(repair);
      if (check.repair?.startsWith('tools/')) {
        const direct = document.createElement('details');
        const summary = document.createElement('summary');
        const command = document.createElement('code');
        summary.textContent = '单独修复命令';
        command.textContent = '.\\' + check.repair.replaceAll('/', '\\');
        direct.append(summary, command);
        row.append(direct);
      } else if (check.repair) row.append(document.createTextNode(check.repair));
      failures.push(row);
    } else {
      if (!check.ready && check.repair) row.append(' · ' + check.repair);
      others.push(row);
    }
  }
  repair.hidden = !failures.length;
  if (!failures.length) get('environment-results').before(repair);
  get('environment-failures').replaceChildren(...failures);
  get('environment-failures').hidden = !failures.length;
  get('environment-results').replaceChildren(...others);
  get('environment-results').hidden = !others.length;
  return failures[0];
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

  const diagnostics = get('detect-live').closest('details');
  let focusFailure = false;
  const configure = get('configure-environment');
  const configurationMessage = get('configuration-status');
  let configuring = false, probing = false, configurationPoll;
  function updateEnvironmentButtons() {
    configure.disabled = configuring || probing;
    get('doctor').disabled = configuring || probing;
  }
  function setConfiguring(value) {
    configuring = value;
    updateEnvironmentButtons();
  }
  function stopDetection() { clearInterval(livePolling); livePolling = undefined; }
  diagnostics.addEventListener('toggle', () => { if (!diagnostics.open) stopDetection(); });
  addEventListener('ppkdc-page', ({ detail }) => {
    if (detail !== 'settings') stopDetection();
    else if (!configuring) void monitorConfiguration();
    focusFailure = detail === 'settings' && location.hash === '#environment-heading';
    if (focusFailure && !get('doctor').disabled) get('doctor').click();
  });
  async function checkEnvironment() {
    probing = true;
    updateEnvironmentButtons();
    get('environment-status').textContent = '正在运行本机环境自检。';
    try {
      const first = showChecks(await (await request('/api/environment')).json());
      if (focusFailure && document.activeElement.matches('body, #environment-heading, a[href="#environment-heading"]')) {
        (first ?? get('environment-heading')).focus({ preventScroll: true });
        first?.scrollIntoView({ block: 'nearest' });
      }
      dispatchEvent(new Event('ppkdc-environment'));
      return true;
    } catch (error) {
      get('environment-status').textContent = error.message;
      return false;
    } finally {
      focusFailure = false;
      probing = false;
      updateEnvironmentButtons();
    }
  }
  get('doctor').addEventListener('click', checkEnvironment);
  async function monitorConfiguration() {
    clearTimeout(configurationPoll);
    try {
      const { repair } = await (await request('/api/environment/configure')).json();
      if (!repair) { setConfiguring(false); return; }
      const output = get('configuration-output');
      output.hidden = false;
      get('configuration-log').textContent = repair.log;
      if (repair.running) {
        setConfiguring(true);
        output.open = true;
        configurationMessage.textContent = '正在配置环境，可以离开此页，操作会在本机继续。';
        configurationPoll = setTimeout(monitorConfiguration, 1000);
      } else {
        const rechecked = configuring ? await checkEnvironment() : null;
        setConfiguring(false);
        if (repair.exitCode !== 0) output.open = true;
        configurationMessage.textContent = repair.exitCode === 0
          ? '训练环境已就绪。' + (rechecked === false ? '页面复检未响应，可点击「重新检测」。' : '')
          : '环境未配置完成，请查看日志后重试。';
      }
    } catch (error) {
      if (configuring) configurationMessage.textContent = error.message;
      setConfiguring(false);
    }
  }
  configure.onclick = async () => {
    setConfiguring(true);
    configurationMessage.textContent = '正在检查需要配置的项目。';
    try {
      await post('/api/environment/configure', {});
      await monitorConfiguration();
    } catch (error) {
      configurationMessage.textContent = error.message;
      setConfiguring(false);
    }
  };
  get('copy-setup-command').onclick = async () => {
    const command = get('setup-command');
    try {
      await navigator.clipboard.writeText(command.textContent);
      get('setup-copy-status').textContent = '已复制准备命令。';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(command);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      get('setup-copy-status').textContent = '已选中命令，按 Ctrl+C 复制。';
    }
  };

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
  get('import-file').addEventListener('change', () => {
    const file = get('import-file').files[0];
    get('restore').disabled = true;
    get('preview').disabled = !file;
    get('migration-status').textContent = file ? file.name + ' · 等待预检' : '请选择迁移 ZIP 包。';
  });
  for (const action of ['preview', 'restore']) {
    get(action).addEventListener('click', async () => {
      const file = get('import-file').files[0];
      if (!file) {
        get('migration-status').textContent = '先选择导出的 ZIP 包。';
        return;
      }
      get('import-file').disabled = true;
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
        get('import-file').disabled = false;
        get('preview').disabled = !get('import-file').files.length;
      }
    });
  }

}
