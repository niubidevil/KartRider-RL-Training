import { showCoursePreview } from './course-preview.mjs';
import { initializeTraining } from './training-view.mjs';
import { initializeTools } from './tools-view.mjs';
import { initializeSelection } from './race-selection.mjs';
import { initializePages } from './pages.mjs';
import { initializeRaceRecords } from './race-records-view.mjs';
import { initializeResources } from './resources-view.mjs';
import { initializeGameLive } from './game-live-view.mjs';
import { initializeArchive } from './archive-view.mjs';

const refresh = initializeTraining();
let selectedKart;
let imageKey;
async function showSelectedKart() {
  if (!selectedKart || !['training-manual', 'training-fixed'].includes(document.documentElement.dataset.page)) return;
  const kart = selectedKart;
  const key = kart.contentHash ?? kart.id;
  if (key === imageKey) return;
  imageKey = key;
  const photo = document.getElementById('desk-kart-photo');
  photo.hidden = true;
  try {
    const { kartSnapshot } = await import('./kart-preview.mjs');
    const source = await kartSnapshot(kart);
    if (imageKey !== key) return;
    photo.src = source;
    await photo.decode();
    if (imageKey === key) photo.hidden = false;
  } catch { /* Keep the local silhouette if 3D preview is unavailable. */ }
}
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
initializePages();
