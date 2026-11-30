import { initializeRace } from './race-view.mjs';
import { initializeTraining } from './training-view.mjs';
import { initializeTools } from './tools-view.mjs';
import { initializeSelection } from './race-selection.mjs';
import { initializePages } from './pages.mjs';
import { initializeRaceRecords } from './race-records-view.mjs';
import { initializeResources } from './resources-view.mjs';
import { initializeGameLive } from './game-live-view.mjs';

const refresh = initializeTraining();
void initializeSelection((track, kart) => {
  void refresh();
  return initializeRace(track, kart);
});
initializeTools();
initializeRaceRecords();
initializeResources();
initializeGameLive();
initializePages();
