import { get } from './shared.mjs';
import { matchesInstalledRace, currentSelection, kartFor, trackFor, trackLine, selectionTitle } from './race-selection.mjs';
import { chooseModel, chooseResource, modelCard } from './selection-gallery.mjs';
import { paintKart } from './resource-gallery.mjs';
const runnable = member => Boolean(member.liveGeneration && matchesInstalledRace(member));

export function initializeLiveSelection() {
  const modelPicker = get('live-model-picker');
  const trackPicker = get('live-track-picker');
  const kartPicker = get('live-kart-picker');
  const play = get('play-live-model');
  const alternatives = get('live-compatible-races');
  let models;
  let modelId;
  let selection;
  let pendingRun;

  const sameRace = (member, race) => member.track === race.track && member.kart === race.kart;
  function pickRun(model, race) {
    const choices = model.selections.filter(member => runnable(member) && (!race || sameRace(member, race)));
    if (!race) return choices[0];
    return choices.reduce((best, member) => (member.fastest?.timeMs ?? Infinity) <
      (best?.fastest?.timeMs ?? Infinity) ? member : best, choices[0]);
  }

  function render() {
    if (!selection) return;
    modelPicker.disabled = !models;
    if (!models) return;
    const model = models.find(item => item.id === modelId);
    const member = model && pickRun(model, selection);
    const pictured = member ?? (model && (pickRun(model) ?? model.selections[0]));
    const track = trackFor(selection.track);
    const kart = kartFor(selection.kart);
    get('live-model-title').textContent = model?.label ?? '选择模型';
    get('live-model-detail').textContent = kartFor(pictured?.kart)?.title ?? '';
    get('live-track-title').textContent = track?.title ?? selection.track;
    get('live-track-detail').textContent = track ? trackLine(track) : '';
    get('live-kart-title').textContent = kart?.title ?? selection.kart;
    get('live-kart-detail').textContent = kart ? '编号 ' + kart.id : '';
    if (document.documentElement.dataset.page === 'live') {
      paintKart(get('live-model-photo'), kartFor(pictured?.kart));
      paintKart(get('live-kart-photo'), kart);
      const photo = get('live-track-photo');
      const src = track?.thumb ? '/api/track/photo?' + new URLSearchParams({ track: track.id }) : '';
      if (photo.dataset.url !== src) {
        photo.dataset.url = src;
        photo.hidden = true;
        photo.onload = () => { if (photo.dataset.url === src) photo.hidden = false; };
        if (src) photo.src = src;
        else photo.removeAttribute('src');
      }
    }
    play.disabled = !member;
    const compatible = new Map();
    if (model && !member) {
      for (const run of model.selections.filter(runnable)) {
        compatible.set(JSON.stringify([run.track, run.kart]), { track: run.track, kart: run.kart, title: selectionTitle(run) });
      }
    }
    const choices = [...compatible.values()];
    const signature = JSON.stringify(choices);
    if (alternatives.dataset.choices !== signature) {
      alternatives.dataset.choices = signature;
      alternatives.hidden = !choices.length;
      alternatives.replaceChildren(...choices.map(({ track, kart, title }) => {
        const use = document.createElement('button');
        use.type = 'button';
        use.textContent = '使用 ' + title;
        use.onclick = () => {
          selection = { track, kart };
          render();
          play.focus();
        };
        return use;
      }));
    }
    let message = '';
    if (model && !member) message = choices.length ? '所选图车没有兼容的封存，可切换到以下组合。' : '该模型在当前游戏版本和已安装的图车中暂无可运行的封存。';
    else if (!model && !models.some(item => pickRun(item))) message = '暂无可实跑的模型。';
    const status = get('live-model-status');
    if (status.textContent !== message) status.textContent = message;
  }
  function syncModel() {
    if (pendingRun && models) {
      const model = models.find(item => item.selections.some(member => member.name === pendingRun));
      if (model) {
        modelId = model.id;
        pendingRun = undefined;
      }
    }
    render();
  }
  modelPicker.onclick = () => {
    const rows = models.map(model => {
      const member = pickRun(model, selection) ?? pickRun(model);
      return modelCard(model, member ?? model.selections[0], member ? '可实跑' : '当前版本暂无可运行封存', Boolean(member));
    });
    void chooseModel(modelPicker, modelId, rows, id => {
      const model = models.find(item => item.id === id);
      const member = model && (pickRun(model, selection) ?? pickRun(model));
      if (!member) return;
      pendingRun = undefined;
      modelId = id;
      selection = { track: member.track, kart: member.kart };
      render();
    });
  };
  trackPicker.onclick = () => void chooseResource('tracks', trackPicker, selection?.track, row => {
    selection = { ...selection, track: row.id };
    render();
  });
  kartPicker.onclick = () => void chooseResource('vehicles', kartPicker, selection?.kart, row => {
    selection = { ...selection, kart: row.id };
    render();
  });
  play.onclick = () => {
    const model = models.find(item => item.id === modelId);
    const member = model && pickRun(model, selection);
    if (member) dispatchEvent(new CustomEvent('ppkdc-live-model', { detail: { ...selection, name: member.name,
      generation: member.liveGeneration } }));
  };
  addEventListener('ppkdc-catalog', () => { selection ??= currentSelection(); syncModel(); });
  addEventListener('ppkdc-page', ({ detail }) => { if (detail === 'live') render(); });
  addEventListener('ppkdc-archive-status', ({ detail }) => { models = detail.models; syncModel(); });
  addEventListener('ppkdc-live-model', ({ detail }) => {
    selection = { track: detail.track, kart: detail.kart };
    pendingRun = detail.name;
    syncModel();
  });
}
