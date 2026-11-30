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
void initializeSelection(track => {
  void refresh();
  return showCoursePreview(track);
});
initializeTools();
initializeRaceRecords();
initializeResources();
initializeGameLive();
initializeArchive();
initializePages();
