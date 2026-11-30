import { actionMasks, validateRecording } from './recording-format.mjs';
export { keyRecording, validateRecording } from './recording-format.mjs';

export function replayKeys(race, record, beforeStep) {
  const replay = keyReplay(race, record);
  let state = race.state();
  while (!replay.done(state)) {
    const next = replay.step(state, beforeStep);
    if (!next) break;
    state = next;
  }
  return state;
}

export function keyReplay(race, record) {
  const duration = validateRecording(record);
  let index = 0;
  let mask = 0;
  return {
    done: state => state.timeMs >= duration || state.finished,
    step(state, beforeStep) {
      const events = [];
      while (record.edges[index]?.[0] === state.timeMs) {
        const [, action, down] = record.edges[index++];
        const bit = actionMasks.get(action);
        mask = down ? mask | bit : mask & ~bit;
        events.push({ action, down: Boolean(down) });
      }
      if (beforeStep?.(mask, events, state) === false) return undefined;
      return race.step(mask, events);
    },
  };
}
