import { get, post, request } from './shared.mjs';
import { reloadCatalog } from './race-selection.mjs';

const grades = { 9: '12代 迅', 8: '11代 V1', 7: '10代 X', 6: '9代 9', 5: '8代半 HT+',
  4: '8代 HT', 3: '7代 Z7', 2: '6代 SR' };
const olderGrades = [['5代 PRO', 'PRO'], ['4代 R4', 'R4'], ['3代 G3', 'G3'], ['2代 E2', 'E2'], ['1代 C1', 'C1']];
const vehicleCategories = [grades[9], grades[8], grades[7], grades[6], grades[5], grades[4], '7代半 Z7+', grades[3],
  grades[2], 'SR-R 特殊', ...olderGrades.map(([name]) => name), '其他', '自定义车型'];
const mapModes = { speed: '竞速', item: '道具' };

function vehicleGeneration(row) {
  if (row.custom) return '自定义车型';
  const { engineGrade, title } = row;
  if ([2, undefined].includes(engineGrade) && /SR\s*[-–—]\s*R/i.test(title)) return 'SR-R 特殊';
  if ([3, undefined].includes(engineGrade) && /Z7\+/i.test(title)) return '7代半 Z7+';
  if (grades[engineGrade]) return grades[engineGrade];
  if (engineGrade === undefined) {
    const modern = vehicleCategories.slice(0, 9).find(name => {
      const token = name.split(' ').at(-1).replace('+', '\\+');
      return new RegExp('(?:^|[^a-z0-9])' + token + '(?:$|[^a-z0-9+])', 'i').test(title);
    });
    if (modern) return modern;
  }
  return olderGrades.find(([, token]) => new RegExp('(?:^|[^a-z0-9])' + token + '(?:$|[^a-z0-9])', 'i').test(title))?.[0] ?? '其他';
}

function resourceCategories(rows, maps) {
  const all = { id: '', title: maps ? '全部地图' : '全部车型', rows };
  if (!maps) return [all, ...vehicleCategories.map(title => ({ id: title, title,
    rows: rows.filter(row => row.generation === title) })).filter(group => group.rows.length)];
  const themes = new Map();
  const extras = new Map();
  for (const row of rows) {
    if (!themes.has(row.theme)) themes.set(row.theme, { id: row.theme, title: row.themeTitle, order: row.themeOrder, rows: [] });
    themes.get(row.theme).rows.push(row);
    if (row.resourceCategory) {
      const id = row.resourceCategory;
      if (!extras.has(id)) extras.set(id, { id, title: row.resourceCategoryTitle ?? id, rows: [] });
      extras.get(id).rows.push(row);
    }
  }
  return [all, ...[...themes.values()].sort((left, right) => left.order - right.order), ...extras.values()];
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
  const filters = { tracks: { category: '', query: '', mode: '' }, vehicles: { category: '', query: '', mode: '' } };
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
    if (!maps) rows = rows.map(row => ({ ...row, generation: vehicleGeneration(row) }));
    const state = filters[type];
    const groups = resourceCategories(rows, maps);
    if (!groups.some(group => group.id === state.category)) state.category = '';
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
    const imports = element('div');
    imports.className = 'resource-imports';
    imports.append(form, diskLabel);

    const browser = element('div');
    browser.className = 'resource-browser';
    const summary = element('aside');
    const summaryTitle = element('h3', maps ? '地图汇总' : '车型汇总');
    summaryTitle.id = 'resource-summary';
    const categories = element('nav');
    categories.className = 'resource-categories';
    categories.setAttribute('aria-labelledby', summaryTitle.id);
    summary.append(summaryTitle, categories);

    const detail = element('section');
    detail.className = 'resource-detail';
    const detailTitle = element('h3');
    detailTitle.id = 'resource-category-title';
    detail.setAttribute('aria-labelledby', detailTitle.id);
    const tools = element('div');
    tools.className = 'resource-filter';
    const filter = element('input');
    filter.type = 'search';
    filter.placeholder = maps ? '按名称或编号查找地图' : '按名称或编号查找车型';
    filter.setAttribute('aria-label', filter.placeholder);
    filter.value = state.query;
    tools.append(filter);
    if (maps) {
      const mode = element('select');
      mode.setAttribute('aria-label', '按赛制筛选');
      mode.add(new Option('全部赛制', ''));
      for (const [id, title] of Object.entries(mapModes)) mode.add(new Option(title, id));
      mode.value = state.mode;
      mode.addEventListener('change', () => { state.mode = mode.value; shown = 24; render(); });
      tools.append(mode);
    }
    const list = element('ul');
    list.className = 'resource-cards';
    list.id = 'resource-cards';
    list.dataset.type = type;
    const count = element('small');
    count.className = 'muted';
    count.setAttribute('role', 'status');
    const more = element('button', '显示更多');
    more.type = 'button';
    const none = element('p', maps ? '没有符合条件的地图。' : '没有符合条件的车型。');
    none.className = 'muted';
    const pageStamp = revision;
    let shown = 24;
    const buttons = new Map();
    for (const group of groups) {
      const button = element('button');
      button.type = 'button';
      button.setAttribute('aria-controls', list.id);
      button.append(element('span', group.title), element('small', String(group.rows.length)));
      button.addEventListener('click', () => { state.category = group.id; shown = 24; render(); });
      categories.append(button);
      buttons.set(group.id, button);
    }
    detail.append(detailTitle, tools, count, list, none, more);
    browser.append(summary, detail);
    body.replaceChildren(imports, browser);

    async function run(task, notice) {
      for (const input of body.querySelectorAll('input, button')) input.disabled = true;
      status.textContent = notice;
      try {
        const result = await task();
        await reloadCatalog();
        if (pageStamp !== revision) return;
        await load(view);
        if (revision !== pageStamp + 1) return;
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
      item.dataset.resourceId = row.id;
      const media = element('div');
      media.className = 'resource-preview';
      const photo = element('img');
      photo.alt = '';
      photo.loading = 'lazy';
      const placeholder = element('small', maps ? '暂无地图预览' : row.ready ? '正在生成车图' : '安装资源后可查看车图');
      photo.onload = () => { media.dataset.loaded = ''; placeholder.hidden = true; };
      photo.onerror = () => { delete media.dataset.loaded; placeholder.hidden = false; };
      media.append(placeholder, photo);
      if (maps && row.photo) photo.src = '/api/track/photo?' + new URLSearchParams({ track: row.id, resource: 1 });
      if (!maps && row.ready) {
        const observer = new IntersectionObserver(entries => {
          if (!entries.some(entry => entry.isIntersecting)) return;
          observer.disconnect();
          previews.delete(observer);
          void import('./kart-preview.mjs').then(module => module.kartSnapshot(row)).then(src => {
            photo.src = src;
          }, () => { placeholder.textContent = '车图暂不可用'; });
        });
        observer.observe(item);
        previews.add(observer);
      }

      const description = element('div');
      const metadata = maps ? [row.themeTitle, mapModes[row.gameType], row.laps && row.laps + ' 圈'] :
        [row.generation, { 1: '道具', 2: '竞速' }[row.kartType]];
      const ready = row.blocked ? '已移除' : row.ready ? '就绪' : row.needsCheck && !row.missing.length ? '待验证启用' :
        row.reason ?? '缺少画面资源';
      const size = row.bytes > 0 ? bytesText(row.installedBytes) + ' / ' + bytesText(row.bytes) : '';
      const condition = element('small', ready);
      condition.className = row.ready ? 'resource-ready' : 'muted';
      description.append(element('strong', row.title), element('small', [row.id, ...metadata, size].filter(Boolean).join(' · ')), condition);

      const actions = element('div');
      actions.className = 'actions';
      if (row.manageable !== false && !row.custom && (!row.ready || row.blocked)) {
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
      item.append(media, description);
      if (actions.childElementCount) item.append(actions);
      return item;
    }
    function render() {
      clearPreviews();
      const group = groups.find(group => group.id === state.category);
      const needle = state.query.trim().toLowerCase();
      const matched = group.rows.filter(row => (!state.mode || row.gameType === state.mode) &&
        `${row.title} ${row.id}`.toLowerCase().includes(needle));
      for (const [id, button] of buttons) button.setAttribute('aria-pressed', String(id === group.id));
      detailTitle.textContent = group.title;
      count.textContent = `${matched.length} ${maps ? '张地图' : '款车型'} · ${matched.filter(row => row.ready).length} 项就绪`;
      list.replaceChildren(...matched.slice(0, shown).map(card));
      none.hidden = matched.length > 0;
      more.hidden = matched.length <= shown;
    }
    filter.addEventListener('input', () => { state.query = filter.value; shown = 24; render(); });
    more.addEventListener('click', () => { shown += 24; render(); });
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
        status.textContent = '';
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
