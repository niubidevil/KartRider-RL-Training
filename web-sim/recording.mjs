import { actionMasks, validateRecording } from './recording-format.mjs';
export { keyRecording, validateRecording } from './recording-format.mjs';

export function replayKeys(race, record, beforeStep) {
  const duration = validateRecording(record);
  let index = 0;
  let mask = 0;
  let state = race.state();
  while (state.timeMs < duration && !state.finished) {
    const events = [];
    while (record.edges[index]?.[0] === state.timeMs) {
      const [, action, down] = record.edges[index++];
      const bit = actionMasks.get(action);
      mask = down ? mask | bit : mask & ~bit;
      events.push({ action, down: Boolean(down) });
    }
    if (beforeStep?.(mask, events, state) === false) break;
    state = race.step(mask, events);
  }
  return state;
}
