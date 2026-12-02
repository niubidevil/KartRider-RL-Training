const grades = { 9: '12代 迅', 8: '11代 V1', 7: '10代 X', 6: '9代 9', 5: '8代半 HT+',
  4: '8代 HT', 3: '7代 Z7', 2: '6代 SR' };
const olderGrades = [['5代 PRO', 'PRO'], ['4代 R4', 'R4'], ['3代 G3', 'G3'], ['2代 E2', 'E2'], ['1代 C1', 'C1']];
const vehicleCategories = [grades[9], grades[8], grades[7], grades[6], grades[5], grades[4], '7代半 Z7+', grades[3],
  grades[2], 'SR-R 特殊', ...olderGrades.map(([name]) => name), '其他', '自定义车型'];
const mapModes = { speed: '竞速', item: '道具' };
const nouns = { tracks: '地图', vehicles: '车型', models: '模型' };
export const bytesText = bytes => (bytes / 1024 ** 2).toFixed(1) + ' MB';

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

function resourceCategories(rows, type) {
  const all = { id: '', title: '全部' + nouns[type], rows };
  if (type === 'models') return [all];
  if (type === 'vehicles') return [all, ...vehicleCategories.map(title => ({ id: title, title,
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

export function paintKart(photo, kart) {
  const key = kart && kart.visualReady !== false && kart.ready !== false ? String(kart.contentHash ?? kart.id) : '';
  if (photo.dataset.kart === key) return;
  photo.hidden = true;
  photo.dataset.kart = key;
  if (!key) return;
  void import('./kart-preview.mjs').then(module => module.kartSnapshot(kart)).then(async source => {
    if (photo.dataset.kart !== key) return;
    photo.src = source;
    await photo.decode();
    if (photo.dataset.kart === key) photo.hidden = false;
  }).catch(() => {});
}

export function galleryElement(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

let serial = 0;
export function createResourceGallery(type, rows, state, renderActions, { statuses, scoreFor } = {}) {
  const element = galleryElement;
  const maps = type === 'tracks';
  const models = type === 'models';
  if (type === 'vehicles') rows = rows.map(row => ({ ...row, generation: vehicleGeneration(row) }));
  const groups = resourceCategories(rows, type);
  if (!groups.some(group => group.id === state.category)) state.category = '';
  const noun = nouns[type];
  const id = ++serial;
  const browser = element('div');
  browser.className = 'resource-browser';
  const summary = element('aside');
  const summaryTitle = element('h3', noun + '汇总');
  summaryTitle.id = 'resource-summary-' + id;
  const categories = element('div');
  categories.className = 'resource-categories';
  categories.setAttribute('role', 'toolbar');
  categories.setAttribute('aria-labelledby', summaryTitle.id);
  summary.append(summaryTitle, categories);

  const detail = element('section');
  detail.className = 'resource-detail';
  const detailTitle = element('h3');
  detailTitle.id = 'resource-category-title-' + id;
  detail.setAttribute('aria-labelledby', detailTitle.id);
  const tools = element('div');
  tools.className = 'resource-filter';
  const search = element('input');
  search.type = 'search';
  search.placeholder = models ? '按名称查找模型' : '按名称或编号查找' + noun;
  search.setAttribute('aria-label', search.placeholder);
  search.value = state.query;
  tools.append(search);
  if (maps) {
    const mode = element('select');
    mode.setAttribute('aria-label', '按赛制筛选');
    mode.add(new Option('全部赛制', ''));
    for (const [value, title] of Object.entries(mapModes)) mode.add(new Option(title, value));
    mode.value = state.mode;
    mode.onchange = () => { state.mode = mode.value; shown = 24; render(); };
    tools.append(mode);
  }
  if (statuses) {
    const status = element('select');
    status.setAttribute('aria-label', '按可用状态筛选');
    for (const [value, label] of Object.entries(statuses)) status.add(new Option(label, value));
    status.value = state.status ?? '';
    status.onchange = () => { state.status = status.value; shown = 24; render(); };
    tools.append(status);
  }
  const list = element('ul');
  list.className = 'resource-cards';
  list.id = 'resource-cards-' + id;
  list.dataset.type = type;
  const count = element('small');
  count.className = 'muted';
  count.setAttribute('role', 'status');
  const more = Object.assign(element('button', '显示更多'), { type: 'button' });
  const none = element('div');
  none.className = 'muted';
  const emptyText = element('p');
  const searchAll = Object.assign(element('button', '在全部' + noun + '搜索'), { type: 'button' });
  none.append(emptyText, searchAll);
  let shown = 24;
  const previews = new Set();
  const dispose = () => { for (const observer of previews) observer.disconnect(); previews.clear(); };
  const buttons = new Map();
  for (const group of groups) {
    const button = Object.assign(element('button'), { type: 'button' });
    button.setAttribute('aria-controls', list.id);
    button.append(element('span', group.title), element('small', String(group.rows.length)));
    button.onclick = () => { state.category = group.id; shown = 24; render(); };
    categories.append(button);
    buttons.set(group.id, button);
  }
  categories.onkeydown = event => {
    const items = [...buttons.values()];
    const index = items.indexOf(event.target);
    if (index < 0) return;
    const next = { ArrowRight: index + 1, ArrowDown: index + 1, ArrowLeft: index - 1, ArrowUp: index - 1,
      Home: 0, End: items.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = items[(next + items.length) % items.length];
    target.focus();
    target.click();
  };
  searchAll.onclick = () => {
    buttons.get('').click();
    search.focus();
  };
  const filters = element('div');
  filters.className = 'resource-search';
  filters.append(tools);
  detail.append(detailTitle, count, list, none, more);
  browser.append(filters, summary, detail);

  function card(row) {
    const item = element('li');
    item.dataset.resourceId = row.id;
    const media = element('div');
    media.className = 'resource-preview';
    const photo = Object.assign(element('img'), { alt: '', loading: 'lazy' });
    const vehicle = models ? row.vehicle : row;
    const imageReady = !maps && vehicle && (vehicle.imageReady ?? vehicle.visualReady ?? vehicle.ready);
    const placeholder = element('small', maps ? '暂无地图预览' : imageReady ? '正在生成车图' : row.placeholder ?? '暂无车型图片');
    photo.onload = () => { media.dataset.loaded = ''; placeholder.hidden = true; };
    media.append(placeholder, photo);
    if (maps && row.photo) photo.src = '/api/track/photo?' + new URLSearchParams({ track: row.id, resource: 1 });
    if (imageReady) {
      const observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        previews.delete(observer);
        void import('./kart-preview.mjs').then(module => module.kartSnapshot(vehicle)).then(src => {
          photo.src = src;
        }, () => { placeholder.textContent = '车图暂不可用'; });
      });
      observer.observe(item);
      previews.add(observer);
    }
    const description = element('div');
    const metadata = models ? row.details : maps ? [row.id, row.themeTitle, mapModes[row.gameType], row.laps && row.laps + ' 圈'] :
      [row.id, row.generation, { 1: '道具', 2: '竞速' }[row.kartType]];
    const condition = element('small', row.condition ?? (row.blocked ? '已移除' : row.ready ? '已安装' :
      row.needsCheck && !row.missing?.length ? '待验证启用' : row.reason ?? '缺少画面资源'));
    condition.className = row.ready ? 'resource-ready' : 'muted';
    const size = row.bytes > 0 ? bytesText(row.installedBytes) + ' / ' + bytesText(row.bytes) : '';
    description.append(element('strong', row.title), element('small', [...metadata, size].filter(Boolean).join(' · ')), condition);
    const score = scoreFor?.(row);
    if (score) description.append(element('small', score));
    item.append(media, description);
    const actions = renderActions(row);
    if (actions.length) {
      const controls = element('div');
      controls.className = 'actions';
      controls.append(...actions);
      item.append(controls);
    }
    return item;
  }
  function render(appendFrom = 0) {
    if (!appendFrom) dispose();
    const group = groups.find(entry => entry.id === state.category);
    const normalize = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
    const needle = normalize(state.query);
    const matched = group.rows.filter(row => (!state.mode || row.gameType === state.mode) &&
      (state.status !== 'ready' || row.ready) && (state.status !== 'unavailable' || !row.ready) &&
      (state.status !== 'practiced' || scoreFor?.(row)) && (normalize(row.title).includes(needle) || normalize(row.id).includes(needle)));
    if (needle) {
      const rank = row => normalize(row.id) === needle ? 0 : normalize(row.title) === needle ? 1 : 2;
      matched.sort((a, b) => rank(a) - rank(b));
    }
    for (const [value, button] of buttons) {
      button.tabIndex = value === group.id ? 0 : -1;
      button.setAttribute('aria-pressed', String(value === group.id));
    }
    detailTitle.textContent = group.title;
    const unit = { tracks: '张地图', vehicles: '款车型', models: '个模型' }[type];
    count.textContent = `${matched.length} ${unit} · ${matched.filter(row => row.ready).length} 项就绪`;
    const cards = matched.slice(appendFrom, shown).map(card);
    if (appendFrom) list.append(...cards);
    else list.replaceChildren(...cards);
    none.hidden = matched.length > 0;
    if (!matched.length) {
      emptyText.textContent = '在「' + group.title + '」中没有符合条件的' + noun + '。';
      searchAll.hidden = !group.id || !needle;
    }
    more.hidden = matched.length <= shown;
  }
  search.oninput = () => { state.query = search.value; shown = 24; render(); };
  more.onclick = () => {
    const firstNew = list.children.length;
    shown += 24;
    render(firstNew);
    const item = list.children[firstNew];
    if (item) {
      item.tabIndex = -1;
      item.focus();
    }
  };
  render();
  return { browser, search, tools, dispose };
}
