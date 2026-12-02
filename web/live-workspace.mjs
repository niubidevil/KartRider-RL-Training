import { get } from './shared.mjs';

let source;
let mode = 'record';
let playing = false;
let restoration;
const currentPage = () => document.documentElement.dataset.page;
const rowSelector = '[data-record-id],[data-history-id],[data-job]';
const controls = 'button,a,summary,select';

function rememberControl(element) {
  if (!element?.matches(controls)) return;
  const row = element.closest(rowSelector);
  return { element, id: element.id, action: element.dataset.action, text: element.textContent,
    row: row && Object.entries(row.dataset).find(([key]) => ['recordId','historyId','job'].includes(key)) };
}

function findControl(saved, root) {
  if (!saved) return;
  if (saved.element.isConnected && root.contains(saved.element)) return saved.element;
  const row = saved.row && [...root.querySelectorAll(rowSelector)].find(item => item.dataset[saved.row[0]] === saved.row[1]);
  if (saved.row && !row) return;
  return [...(row ?? root).querySelectorAll(controls)].find(item => saved.action ? item.dataset.action === saved.action :
    saved.id ? item.id === saved.id : item.textContent === saved.text);
}

function render() {
  get('record-mode').setAttribute('aria-pressed', String(mode === 'record'));
  get('model-mode').setAttribute('aria-pressed', String(mode === 'model'));
  get('live-record-config').hidden = playing || mode !== 'record';
  get('live-model-config').hidden = playing || mode !== 'model';
  get('player-heading').hidden = get('playback-actions').hidden = !playing;
}

export function setPlaying(value) { playing = value; render(); }
export function currentLiveMode() { return mode; }
export function selectLiveMode(value) {
  if (mode !== value) {
    mode = value;
    dispatchEvent(new Event('ppkdc-live-mode-change'));
  }
  render();
}

export function enterLive(value, trigger = document.activeElement) {
  if (currentPage() !== 'live') {
    const dialogs = [...document.querySelectorAll('dialog[open]')];
    const details = [...document.querySelectorAll('details[open][data-history-id]')].map(item => item.dataset.historyId);
    source = {
      page: currentPage(), y: scrollY, trigger: rememberControl(trigger), details,
      dialogs: dialogs.map(dialog => ({ id: dialog.id, run: dialog.dataset.run, model: dialog.dataset.modelId, recordId: dialog.dataset.sourceRecord, y: dialog.scrollTop })),
      scrolls: [...document.querySelectorAll('dialog[open] .table-wrap, #archive-records')].map(item => [item.id, item.scrollTop, item.scrollLeft]),
    };
    for (const layer of [...source.dialogs].reverse()) {
      get(layer.id).close();
      layer.opener = rememberControl(document.activeElement);
    }
    const heading = dialogs.at(-1)?.getAttribute('aria-labelledby');
    const label = (heading && get(heading)?.textContent.trim()) ||
      ({ data: '模型成绩', overview: '总览', 'training-history': '历史任务', 'training-current': '当前任务' })[source.page] || '来源';
    get('replay-return').textContent = '返回' + label;
    get('replay-return').hidden = false;
    get('replay-return').disabled = false;
    location.hash = 'live';
  }
  selectLiveMode(value);
}

function restore(saved) {
  const timer = new AbortController();
  restoration?.abort();
  restoration = timer;
  for (const d of saved.dialogs) {
    findControl(d.opener, document)?.focus({ preventScroll: true });
    if (d.id === 'model-history-dialog') dispatchEvent(new CustomEvent('ppkdc-model-history', { detail: { id: d.model, recordId: d.recordId, restoring: true } }));
    if (d.id === 'task-inspector') dispatchEvent(new CustomEvent('ppkdc-history-job', { detail: { run: d.run } }));
    if (d.id === 'training-analysis') dispatchEvent(new CustomEvent('ppkdc-history-analysis', { detail: d.run }));
    get(d.id).addEventListener('close', () => {
      if (currentPage() === saved.page && document.activeElement === document.body) findControl(d.opener, document)?.focus({ preventScroll: true });
    }, { once: true });
  }
  const observer = new MutationObserver(focus);
  const timeout = setTimeout(() => timer.abort(), 6000);
  timer.signal.addEventListener('abort', () => { clearTimeout(timeout); observer.disconnect(); }, { once: true });
  function focus() {
    if (timer.signal.aborted || currentPage() !== saved.page) return;
    const root = saved.dialogs.length ? get(saved.dialogs.at(-1).id) : document.querySelector('[data-page="' + saved.page + '"]') ?? document;
    for (const d of root.querySelectorAll('details[data-history-id]')) if (!d.open && saved.details.includes(d.dataset.historyId)) d.open = true;
    const target = findControl(saved.trigger, root);
    if (!target || target.disabled || !target.getClientRects().length) return;
    timer.abort();
    target.focus({ preventScroll: true });
    for (const [id, top, left] of saved.scrolls) (id ? get(id) : root.querySelector('.table-wrap'))?.scrollTo(left, top);
    for (const d of saved.dialogs) get(d.id).scrollTop = d.y;
    scrollTo(0, saved.y);
  }
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled','open'] });
  requestAnimationFrame(focus);
}

export function initializeLiveWorkspace() {
  get('record-mode').onclick = () => selectLiveMode('record');
  get('model-mode').onclick = () => selectLiveMode('model');
  get('replay-return').onclick = () => {
    if (!source) return;
    get('replay-return').disabled = true;
    history.back();
  };
  addEventListener('ppkdc-page', ({ detail }) => {
    restoration?.abort();
    if (detail === 'live' || !source) return;
    const saved = source;
    source = undefined;
    get('replay-return').hidden = true;
    if (detail === saved.page) requestAnimationFrame(() => { if (currentPage() === saved.page) restore(saved); });
  });
  render();
}
