import { get, post, request } from './shared.mjs';
import { reloadCatalog } from './race-selection.mjs';

function vehicleSeries(title) {
  const name = title.replace(/[（(][^）)]*[）)]/g, '').trim();
  const family = /^(?:黄金|白色|黑色|像素)?(疾影|棉花糖|尖峰|正义|马拉松|爆裂|合金)(?:$|\s|(?:SR|PRO|C1|E2|R4|Z7|HT|9|迅))/i.exec(name);
  return family?.[1] ?? (name.replace(/\s*(?:SR|PRO|C1|E2|R4|R5|G3|G4|G5|G6|Z7|HT\+?|V1|X|9|迅)(?:[\s+_-].*)?$/i, '').trim() || name);
}

function uniqueMaps(rows) {
  const entries = new Map();
  for (const row of rows) {
    const key = row.canonical ? row.canonical + '/' + row.laps : row.sourceKey || row.id;
    const old = entries.get(key);
    const score = item => Number(item.id === item.canonical) * 4 + Number(item.ready || item.blocked) * 2 + Number(!item.reason);
    if (!old || score(old) < score(row)) entries.set(key, row);
  }
  return [...entries.values()];
}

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
  let selectedSeries = '';
  const previews = new Set();
  function clearPreviews() {
    for (const observer of previews) observer.disconnect();
    previews.clear();
  }
  const versionName = row => (row.version ? 'KartSim v' + row.version : 'KartSim') + ' · ' + row.revision.slice(0, 8);
  const bytesText = bytes => (bytes / 1024 ** 2).toFixed(1) + ' MB';

  function showVersions(data) {
    const current = data.versions.find(row => row.revision === data.active);
    const summary = element('p', '正在使用 ' + (current ? versionName(current) : data.active.slice(0, 8)));
    const select = element('select');
    select.setAttribute('aria-label', '选择游戏端版本');
    for (const version of data.versions) {
      const ready = version.installed && version.compatible;
      const option = new Option(versionName(version) + (version.revision === data.active ? ' · 使用中' :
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
    if (maps) rows = uniqueMaps(rows);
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
    function card(row) {
        const item = element('li');
        const description = element('span');
        if (maps) {
          const photo = element('img');
          photo.loading = 'lazy';
          photo.alt = '';
          photo.src = '/api/track/photo?track=' + encodeURIComponent(row.id);
          photo.onerror = () => { photo.hidden = true; };
          item.append(photo);
        } else {
          const photo = element('img');
          photo.alt = '';
          photo.hidden = true;
          const provisional = element('small', row.ready ? '正在生成车图' : '安装资源后可查看车图');
          item.append(photo, provisional);
          if (row.ready) {
            const observer = new IntersectionObserver(entries => {
              if (!entries.some(entry => entry.isIntersecting)) return;
              observer.disconnect();
              previews.delete(observer);
              void import('./kart-preview.mjs').then(module => module.kartSnapshot(row)).then(src => {
                photo.src = src; photo.hidden = false; provisional.hidden = true;
              }, () => { provisional.textContent = '车图暂不可用'; });
            });
            observer.observe(item);
            previews.add(observer);
          }
        }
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
    }
    function render() {
      clearPreviews();
      const needle = filter.value.trim().toLowerCase();
      const matched = rows.filter(row => (row.title + ' ' + row.id).toLowerCase().includes(needle));
      if (maps) {
        count.textContent = matched.length + ' 张地图';
        list.replaceChildren(...matched.slice(0, shown).map(card));
        more.hidden = matched.length <= shown;
        return;
      }
      const series = new Map();
      for (const row of matched) {
        const name = row.custom ? '自定义' : vehicleSeries(row.title);
        if (!series.has(name)) series.set(name, []);
        series.get(name).push(row);
      }
      count.textContent = series.size + ' 个系列 · ' + matched.length + ' 款车型';
      list.replaceChildren(...[...series].slice(0, shown).map(([name, models]) => {
        const group = element('li');
        group.className = 'series-group';
        const toggle = element('button', name + ' · ' + models.length + ' 款');
        toggle.setAttribute('aria-expanded', String(selectedSeries === name));
        toggle.onclick = () => { selectedSeries = selectedSeries === name ? '' : name; render(); };
        group.append(toggle);
        if (selectedSeries === name) {
          const cards = element('ul');
          cards.className = 'resource-list model-cards';
          cards.append(...models.map(card));
          group.append(cards);
        }
        return group;
      }));
      more.hidden = series.size <= shown;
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
    clearPreviews();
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
    else { clearPreviews(); revision += 1; }
  });
}
