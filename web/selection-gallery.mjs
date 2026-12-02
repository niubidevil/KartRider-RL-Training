import { get, request } from './shared.mjs';
import { createResourceGallery, galleryElement as element } from './resource-gallery.mjs';
import { kartFor, trackFor, trackScore } from './race-selection.mjs';

const dialog = get('selection-gallery');
const body = get('selection-gallery-body');
const cache = new Map();
const filters = new Map();
let sequence = 0;
let activeGallery;
let opener;
let returnPicker;
const back = get('resource-return');
back.onclick = () => {
  if (returnPicker) location.hash = returnPicker.hash;
};
addEventListener('ppkdc-page', ({ detail }) => {
  if (!returnPicker) return;
  if (detail === returnPicker.page) {
    const saved = returnPicker;
    returnPicker = undefined;
    back.hidden = true;
    requestAnimationFrame(() => {
      scrollTo(0, saved.y);
      saved.button.focus({ preventScroll: true });
      saved.button.click();
    });
  } else if (!detail.startsWith('resources-')) { returnPicker = undefined; back.hidden = true; }
});

function resources(type) {
  if (!cache.has(type)) cache.set(type, request('/api/resources?type=' + type).then(response => response.json()).catch(error => {
    cache.delete(type);
    throw error;
  }));
  return cache.get(type);
}

addEventListener('ppkdc-catalog', () => cache.clear());
addEventListener('ppkdc-page', () => { if (dialog.open) dialog.close(); });
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  sequence++;
  activeGallery?.dispose();
  activeGallery = undefined;
  body.replaceChildren();
  if (opener && !opener.closest('[hidden]')) opener.focus();
  opener = undefined;
});

async function open(type, button, selected, getRows, choose, options) {
  const version = ++sequence;
  opener = button;
  activeGallery?.dispose();
  get('selection-gallery-heading').textContent = button.getAttribute('aria-label');
  const notice = element('p', '正在读取目录。');
  notice.setAttribute('role', 'status');
  body.replaceChildren(notice);
  if (!dialog.open) dialog.showModal();
  try {
    const rows = await getRows();
    if (version !== sequence || !dialog.open) return;
    const state = filters.get(button.id) ?? { category: '', query: '', mode: '' };
    filters.set(button.id, state);
    activeGallery = createResourceGallery(type, rows, state, row => {
      const current = String(row.id) === String(selected);
      const action = Object.assign(element('button', current ? '已选择' : '选择'), {
        type: 'button', disabled: !row.ready || current,
      });
      action.setAttribute('aria-label', (current ? '已选择' : '选择') + ' ' + row.title);
      if (current) action.setAttribute('aria-current', 'true');
      action.onclick = () => {
        dialog.close();
        choose(row);
      };
      if (row.ready || type === 'models') return [action];
      const manage = Object.assign(element('button', '管理资源'), { type: 'button' });
      manage.onclick = () => {
        returnPicker = { button, hash: location.hash, y: scrollY, page: document.documentElement.dataset.page };
        back.textContent = '返回' + (button.closest('#live-panel') ? '实跑选择' : '训练选择');
        back.hidden = false;
        dialog.close();
        dispatchEvent(new CustomEvent('ppkdc-resource-find', { detail: { type, id: row.id } }));
        location.hash = 'resources-' + type;
      };
      return [action, manage];
    }, options);
    body.replaceChildren(activeGallery.browser);
    activeGallery.search.focus();
  } catch (error) {
    if (version === sequence && dialog.open) notice.textContent = error.message;
  }
}

export function chooseResource(type, button, selected, choose) {
  const maps = type === 'tracks';
  const lookup = maps ? trackFor : kartFor;
  return open(type, button, selected, async () => (await resources(type)).map(row => {
    const asset = lookup(row.id);
    return { ...row, laps: asset?.laps ?? row.laps, ready: Boolean(asset && !asset.reason),
      condition: asset && !asset.reason ? (row.ready ? '已安装 · 可训练' : '可训练 · 画面需补资源')
        : row.blocked ? '已移除' : row.manageable === false ? '待适配' : asset?.reason ?? row.reason ?? '待补资源',
      reason: asset?.reason ?? row.reason ?? '当前版本不可用', imageReady: asset?.visualReady ?? row.ready };
  }), choose, maps ? { statuses: { '': '全部状态', ready: '可用', unavailable: '待补资源或适配', practiced: '已训练' },
    scoreFor: row => trackScore(row.id) } : undefined);
}

export function modelCard(model, member, condition, ready = true) {
  const vehicle = kartFor(member?.kart);
  return { id: model.id, title: model.label, vehicle, ready, condition,
    details: member ? [trackFor(member.track)?.title ?? member.track, vehicle?.title ?? member.kart] : [] };
}

export function chooseModel(button, selected, rows, choose) {
  return open('models', button, selected, () => rows, row => choose(row.id));
}
