import { get, post, request } from './shared.mjs';
import { reloadCatalog } from './race-selection.mjs';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function initializeResources() {
  const title = get('resources-heading');
  const body = get('resources-content');
  const status = get('resources-message');
  let view;
  let revision = 0;
  const bytesText = bytes => (bytes / 1024 ** 2).toFixed(1) + ' MB';

  function showVersions(data) {
    const summary = element('p', '正在使用 ' + data.active);
    const select = element('select');
    select.setAttribute('aria-label', '选择游戏端版本');
    for (const version of data.versions) {
      const ready = version.installed && version.compatible;
      const option = new Option(version.revision + (version.revision === data.active ? ' · 使用中' :
        ready ? ' · 已就绪' : ' · 待检查'), version.revision);
      option.disabled = !ready;
      select.add(option);
    }
    const canStartRequested = data.versions.some(version => version.revision === data.requested && version.installed && version.compatible);
    select.value = canStartRequested ? data.requested : data.active;
    const apply = element('button', '设为下次启动版本');
    apply.type = 'button';
    const selector = element('div');
    selector.className = 'actions';
    selector.append(select, apply);
    const form = element('form');
    form.className = 'actions';
    const label = element('label', 'KartSim 完整提交号');
    const input = element('input');
    input.required = true;
    input.pattern = '[a-fA-F0-9]{40}';
    input.spellcheck = false;
    input.autocomplete = 'off';
    label.append(input);
    const install = element('button', '安装并检查');
    install.type = 'submit';
    form.append(label, install);
    body.replaceChildren(summary, selector, form);
    status.textContent = data.active === data.requested ? '' :
      canStartRequested ? '已选择 ' + data.requested + '，重启控制台后生效。' : '选择的版本尚未就绪。';

    async function change(action, wanted) {
      const stamp = revision;
      apply.disabled = install.disabled = true;
      status.textContent = action === 'install' ? '正在准备游戏端并运行仿真检查。' : '正在保存启动版本。';
      try {
        const result = await post('/api/game-versions/' + action, { revision: wanted });
        if (stamp === revision) showVersions(result);
      } catch (error) {
        if (stamp === revision) status.textContent = error.message;
      } finally {
        apply.disabled = install.disabled = false;
      }
    }
    apply.addEventListener('click', () => void change('select', select.value));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void change('install', input.value.trim());
    });
  }

  function showAssets(type, rows) {
    const maps = type === 'tracks';
    const importLabel = element('label', maps ? '导入地图工坊地图' : '导入车型配置');
    const upload = element('input');
    upload.type = 'file';
    upload.accept = maps ? '.kartmap' : '.json';
    importLabel.append(upload);
    const form = element('form');
    form.className = 'actions';
    form.append(importLabel);
    let chassis;
    if (!maps) {
      const label = element('label', '自定义车模 GLB');
      chassis = element('input');
      chassis.type = 'file';
      chassis.accept = '.glb';
      label.append(chassis);
      form.append(label);
    }
    const add = element('button', '导入并检查');
    add.type = 'submit';
    form.append(add);
    const diskLabel = element('label', '导入现有游戏资源容器');
    const disk = element('input');
    disk.type = 'file';
    disk.accept = '.rho,.rho5,.pk';
    diskLabel.append(disk);
    const filter = element('input');
    filter.type = 'search';
    filter.placeholder = maps ? '按名称或编号查找地图' : '按名称或编号查找车型';
    filter.setAttribute('aria-label', filter.placeholder);
    const list = element('ul');
    list.className = 'resource-list';
    const count = element('small');
    const more = element('button', '显示更多');
    more.type = 'button';
    const pageStamp = revision;
    let shown = 25;
    body.replaceChildren(form, diskLabel, filter, count, list, more);

    async function run(task, notice) {
      for (const input of body.querySelectorAll('input, button')) input.disabled = true;
      status.textContent = notice;
      try {
        const result = await task();
        await reloadCatalog();
        if (pageStamp !== revision) return;
        await load(view);
        status.textContent = result.freed === undefined ? '资源操作完成。' :
          '已移除 · 本版本移除 ' + bytesText(result.freed) + ' 独占容器。';
      } catch (error) {
        if (pageStamp === revision) status.textContent = error.message;
      } finally {
        if (pageStamp === revision) for (const input of body.querySelectorAll('input, button')) input.disabled = false;
      }
    }
    function render() {
      const needle = filter.value.trim().toLowerCase();
      const matched = rows.filter(row => (row.title + ' ' + row.id).toLowerCase().includes(needle));
      count.textContent = '匹配 ' + matched.length + ' 项 · 显示 ' + Math.min(matched.length, shown) + ' 项';
      list.replaceChildren(...matched.slice(0, shown).map(row => {
        const item = element('li');
        const description = element('span');
        description.append(element('strong', row.title), element('small',
          ' · ' + row.id + (row.laps ? ' · ' + row.laps + ' 圈' : '') +
          ' · ' + (row.custom ? '自定义' : bytesText(row.installedBytes) + ' / ' + bytesText(row.bytes)) +
          ' · ' + (row.blocked ? '已移除' : row.ready ? '就绪' : row.needsCheck && !row.missing.length ? '待验证启用'
            : row.reason ?? '缺少画面资源')));
        const actions = element('span');
        actions.className = 'actions';
        if (!row.custom && (!row.ready || row.blocked)) {
          const enable = element('button', row.blocked ? '恢复' : row.needsCheck && !row.missing.length ? '验证启用' : '下载所需资源');
          enable.type = 'button';
          enable.addEventListener('click', () => void run(() => post('/api/resources/' + type + '/enable', { id: row.id }),
            '正在准备资源并验证运行。'));
          actions.append(enable);
        }
        if (row.installedBytes > 0 && !row.blocked) {
          const remove = element('button', '移除');
          remove.type = 'button';
          remove.addEventListener('click', () => {
            if (confirm('移除「' + row.title + '」的本机资源？')) {
              void run(() => post('/api/resources/' + type + '/disable', { id: row.id }), '正在移除资源。');
            }
          });
          actions.append(remove);
        }
        item.append(description, actions);
        return item;
      }));
      more.hidden = matched.length <= shown;
    }
    filter.addEventListener('input', () => { shown = 25; render(); });
    more.addEventListener('click', () => { shown += 25; render(); });
    render();

    disk.addEventListener('change', () => {
      const file = disk.files[0];
      if (!file) return;
      void run(async () => (await request('/api/resources/container?' + new URLSearchParams({ name: file.name }), {
        method: 'POST', body: file,
      })).json(), '正在核对容器的长度和 SHA-256。');
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const file = upload.files[0];
      if (!file) { status.textContent = '请选择资源文件。'; return; }
      void run(async () => {
        if (maps) return (await request('/api/resources/tracks/import', { method: 'POST', body: file })).json();
        const config = JSON.parse(await file.text());
        if (chassis.files[0]) {
          const model = chassis.files[0];
          if (model.size > 9 * 1024 ** 2) throw new Error('车模超过 9 MB。');
          const reader = new FileReader();
          config.glb = await new Promise((resolve, reject) => {
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(model);
          });
        }
        return post('/api/resources/vehicles/import', config);
      }, '正在导入并验证图车。');
    });
  }

  async function load(page) {
    view = page;
    const stamp = ++revision;
    title.textContent = { 'resources-client': '网页游戏端', 'resources-tracks': '地图', 'resources-vehicles': '车型' }[view];
    body.replaceChildren();
    status.textContent = '正在读取本机资源。';
    try {
      if (view === 'resources-client') {
        const data = await (await request('/api/game-versions')).json();
        if (stamp === revision) showVersions(data);
      } else {
        const type = view === 'resources-tracks' ? 'tracks' : 'vehicles';
        const rows = await (await request('/api/resources?type=' + type)).json();
        if (stamp !== revision) return;
        showAssets(type, rows);
        status.textContent = rows.filter(item => item.ready).length + ' / ' + rows.length + ' 项就绪';
      }
    } catch (error) {
      if (stamp === revision) status.textContent = error.message;
    }
  }

  addEventListener('ppkdc-page', event => {
    if (event.detail.startsWith('resources-')) void load(event.detail);
    else revision += 1;
  });
}
