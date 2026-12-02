import { showCoursePreview } from './course-preview.mjs';
import { initializeTraining } from './training-view.mjs';
import { initializeTools } from './tools-view.mjs';
import { currentSelection, initializeSelection, selectRace } from './race-selection.mjs';
import { initializePages } from './pages.mjs';
import { initializeRaceRecords } from './race-records-view.mjs';
import { initializeResources } from './resources-view.mjs';
import { initializeGameLive } from './game-live-view.mjs';
import { initializeArchive } from './archive-view.mjs';
import { initializeModelHistory } from './model-history.mjs';
import { initializeLiveSelection } from './live-selection.mjs';
import { chooseResource } from './selection-gallery.mjs';
import { paintKart } from './resource-gallery.mjs';
import { get } from './shared.mjs';

import { initializeLiveWorkspace } from './live-workspace.mjs';

initializeLiveWorkspace();
const refresh = initializeTraining();
let selectedKart;
function showSelectedKart() {
  if (!selectedKart || !['training-manual', 'training-fixed'].includes(document.documentElement.dataset.page)) return;
  paintKart(get('desk-kart-photo'), selectedKart);
}
for (const [id, type, field] of [['course-picker', 'tracks', 'track'], ['kart-picker', 'vehicles', 'kart']]) {
  const button = get(id);
  button.onclick = () => void chooseResource(type, button, currentSelection()[field], row => {
    try { void selectRace({ ...currentSelection(), [field]: row.id }); }
    catch (error) { get('header-track-state').textContent = error.message; }
  });
}
initializeLiveSelection();
addEventListener('ppkdc-page', showSelectedKart);
void initializeSelection((track, kart) => {
  selectedKart = kart;
  void showSelectedKart();
  void refresh();
  return showCoursePreview(track);
});
initializeTools();
initializeRaceRecords();
initializeResources();
initializeGameLive();
initializeArchive();
initializeModelHistory();
initializePages();
