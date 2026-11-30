import { get, post, raceClock, request } from './shared.mjs';

let tracks = [];
let karts = [];
let track = { id: 'village_R01', title: '城镇高速公路', laps: 2 };
let kart = { id: 373, title: '正义 HT+' };
let ready = false;
let page = 0;
const pageSize = 18;
const select = get('kart-select');
let stats = {};
let personal = {};
let applySelection;
let refreshCatalog;

export const currentSelection = () => ({ track: track.id, kart: kart.id });
export const selectionReady = () => ready;
export const personalTime = () => personal[track.id];
export const reloadCatalog = () => refreshCatalog?.();
export async function selectRace(configuration) {
  const nextTrack = tracks.find(row => row.id === configuration.track && !row.reason);
  const nextKart = karts.find(row => row.id === configuration.kart && !row.reason);
  if (!applySelection || !nextTrack || !nextKart) throw new Error('请先准备该记录使用的赛道和车型。');
  track = nextTrack;
  kart = nextKart;
  get('kart-search').value = '';
  renderKarts();
  if (get('course-picker').open) renderTracks();
  sessionStorage.setItem('ppkdc-race', JSON.stringify(currentSelection()));
  return applySelection();
}
export const selectionTitle = ({ track: id = 'village_R01', kart: vehicle = 373 } = currentSelection()) =>
  (tracks.find(item => item.id === id)?.title ?? id) + ' / ' + (karts.find(item => item.id === vehicle)?.title ?? vehicle);
const matches = (row, filter) => (row.title + ' ' + row.id).toLowerCase().includes(filter);
const trackLine = row => row.id + ' · ' + row.laps + ' 圈' + (row.practice ? ' · 独立计时练习' : '');

function renderTracks() {
  const filter = get('course-search').value.trim().toLowerCase();
  const state = get('course-filter').value;
  const visible = tracks.filter(row => matches(row, filter) && {
    all: true, ready: !row.reason, unavailable: Boolean(row.reason), personal: Boolean(personal[row.id]),
    practiced: Boolean(stats[row.id]), competitive: !row.reason && !row.practice,
  }[state]);
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  page = Math.min(pages - 1, page);
  const enabled = tracks.filter(row => !row.reason).length;
  get('course-count').textContent = enabled + ' / ' + tracks.length + ' 可训练 · 匹配 ' + visible.length +
    (pages > 1 ? ' · ' + (page + 1) + ' / ' + pages + ' 页' : '');
  get('course-prev').disabled = page === 0;
  get('course-next').disabled = page + 1 >= pages;
  get('course-options').replaceChildren(...visible.slice(page * pageSize, (page + 1) * pageSize).map(row => {
    const li = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = row.title;
    const detail = document.createElement('small');
    detail.textContent = trackLine(row) + (row.reason ? ' · ' + row.reason : '');
    if (row.reason) {
      li.className = 'unavailable';
      li.append(title, detail);
    } else {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.track = row.id;
      if (row.id === track.id) button.setAttribute('aria-current', 'true');
      button.append(title, detail);
      if (row.thumb) {
        const photo = document.createElement('img');
        photo.loading = 'lazy';
        photo.width = 54;
        photo.height = 32;
        photo.alt = '';
        photo.src = '/api/track/photo?track=' + encodeURIComponent(row.id);
        button.prepend(photo);
      }
      const score = stats[row.id];
      if (score?.time || score?.active || personal[row.id]) {
        const result = document.createElement('small');
        result.className = 'course-score';
        result.textContent = [score?.time && 'AI ' + raceClock(score.time), personal[row.id] && '个人 ' + raceClock(personal[row.id]), score?.active && '训练中'].filter(Boolean).join(' · ');
        button.append(result);
      }
      li.append(button);
    }
    return li;
  }));
}

function renderRecords() {
  const time = personalTime();
  const best = stats[track.id];
  get('personal-best').textContent = raceClock(time);
  get('track-best').textContent = raceClock(best?.time);
  get('track-best-note').textContent = best?.time ? (karts.find(k => k.id === best.kart)?.title ?? best.kart) + ' · ' + best.run : '暂无网页仿真成绩';
  const delta = time && best?.time ? best.time - time : null;
  get('personal-gap').textContent = delta === null ? '—' : `${delta > 0 ? '+' : ''}${(delta / 1000).toFixed(3)} s`;
  get('personal-gap-note').textContent = delta === null ? '当前赛道' : delta === 0 ? '持平' : delta > 0 ? '个人记录更快' : 'AI 网页成绩更快';
}

export function updateTrackStats(values) {
  const changed = JSON.stringify(values) !== JSON.stringify(stats);
  stats = values;
  renderRecords();
  if (changed && get('course-picker').open) renderTracks();
}

function renderKarts() {
  const filter = get('kart-search').value.trim().toLowerCase();
  const matchesFilter = karts.filter(row => matches(row, filter));
  const visible = matchesFilter.some(row => row.id === kart.id) ? matchesFilter : [kart, ...matchesFilter];
  select.replaceChildren(...visible.map(row => {
    const option = new Option(row.title + ' · ' + row.id + (row.reason ? ' · 缺参数' : ''), row.id);
    option.disabled = Boolean(row.reason);
    return option;
  }));
  select.value = String(kart.id);
  const available = karts.filter(row => !row.reason).length;
  get('kart-count').textContent = available + ' / ' + karts.length + ' 款可训练 · 匹配 ' + matchesFilter.length +
    ' 款。车辆各用标准速度参数，车体尺寸使用公共夹具。';
}

function syncTitles() {
  get('selected-course-code').textContent = track.id.toUpperCase() + ' · 网页仿真';
  get('selected-course-title').textContent = get('catalog-course-title').textContent = track.title;
  get('selected-race-spec').textContent = kart.title + ' / 单人计时 / ' + track.laps + ' 圈';
  get('catalog-course-spec').textContent = trackLine(track);
  get('catalog-current-kart').textContent = kart.title + ' · ' + kart.id;
}

export async function initializeSelection(onChange) {
  function apply() {
    syncTitles();
    renderRecords();
    return onChange(track, kart);
  }
  function useCatalog(catalog, wanted) {
    tracks = catalog.tracks;
    karts = catalog.vehicles;
    const course = tracks.find(row => row.id === wanted?.track && !row.reason) ??
      tracks.find(row => row.id === track.id && !row.reason) ?? tracks.find(row => !row.reason);
    const vehicle = karts.find(row => row.id === wanted?.kart && !row.reason) ??
      karts.find(row => row.id === kart.id && !row.reason) ?? karts.find(row => !row.reason);
    ready = Boolean(course && vehicle);
    if (course) track = course;
    if (vehicle) kart = vehicle;
    select.disabled = !ready;
  }
  refreshCatalog = async () => {
    useCatalog(await (await request('/api/catalog')).json(), currentSelection());
    renderKarts();
    renderTracks();
    if (ready) return apply();
    get('race-status').textContent = '请从资源管理准备一张赛道和一辆车。';
  };
  try {
    const catalog = await (await request('/api/catalog')).json();
    personal = await (await request('/api/personal-records')).json();
    let stored;
    try { stored = JSON.parse(sessionStorage.getItem('ppkdc-race')); } catch { /* Discard invalid selection. */ }
    useCatalog(catalog, stored);
    applySelection = apply;
    select.disabled = !ready;
    const editor = get('record-editor');
    let editedTrack;
    get('edit-record').addEventListener('click', () => {
      editedTrack = track.id;
      editor.returnValue = '';
      get('record-seconds').value = personal[editedTrack] ? personal[editedTrack] / 1000 : '';
      editor.showModal();
    });
    editor.addEventListener('close', async () => {
      const seconds = get('record-seconds').valueAsNumber;
      const ms = editor.returnValue === 'clear' ? null : editor.returnValue === 'save' && Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
      if (ms === undefined) return;
      try {
        personal = await post('/api/personal-records', { track: editedTrack, ms });
        renderRecords();
        renderTracks();
      } catch (error) { get('personal-gap-note').textContent = error.message; }
    });
    get('demo-preset').addEventListener('click', () => {
      const course = tracks.find(row => row.id === 'village_R01' && !row.reason);
      const vehicle = karts.find(row => row.id === 1587 && !row.reason);
      if (!course || !vehicle) return;
      ({ track, kart } = { track: course, kart: vehicle });
      get('kart-search').value = '';
      renderKarts();
      renderTracks();
      sessionStorage.setItem('ppkdc-race', JSON.stringify(currentSelection()));
      apply();
    });
    get('course-picker').addEventListener('toggle', () => { if (get('course-picker').open) renderTracks(); });
    const filter = () => { page = 0; renderTracks(); };
    get('course-search').addEventListener('input', filter);
    get('course-filter').addEventListener('change', filter);
    get('course-prev').addEventListener('click', () => { page--; renderTracks(); });
    get('course-next').addEventListener('click', () => { page++; renderTracks(); });
    get('course-options').addEventListener('click', event => {
      const id = event.target.closest('button')?.dataset.track;
      const next = tracks.find(row => row.id === id && !row.reason);
      if (!next || next.id === track.id) return;
      track = next;
      renderTracks();
      get('course-options').querySelector('[aria-current="true"]')?.focus();
      sessionStorage.setItem('ppkdc-race', JSON.stringify(currentSelection()));
      apply();
    });
    get('kart-search').addEventListener('input', renderKarts);
    select.addEventListener('change', () => {
      const next = karts.find(row => row.id === Number(select.value) && !row.reason);
      if (!next || next.id === kart.id) return;
      kart = next;
      sessionStorage.setItem('ppkdc-race', JSON.stringify(currentSelection()));
      apply();
    });
    renderKarts();
    if (ready) apply();
  } catch (error) {
    get('course-count').textContent = get('race-status').textContent = '目录读取失败 · ' + error.message;
  }
}
