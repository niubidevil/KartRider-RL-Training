import { createInterface } from 'node:readline';
import { requireSelection, vehicleById } from './race-catalog.mjs';
import { prepareTrackRuntime } from './prepare-track-runtime.mjs';
import { registerGameImports } from './game-version.mjs';

const { track, kart, trackHash, kartHash, raceMode } = requireSelection({
  track: process.argv[2], kart: process.argv[3] === undefined ? undefined : Number(process.argv[3]),
});
await prepareTrackRuntime();
registerGameImports();
const [{ createRace }, { loadNodeRoad }] = await Promise.all([
  import('./kartsim.mjs'), import('./load-node.mjs'),
]);
const settings = JSON.parse(process.argv[4] ?? '{}');
const vehicle = vehicleById(kart);
if (vehicle.custom) settings.vehicleData = { spec: vehicle.physics, visual: vehicle.visual, dimensions: vehicle.dimensions };
const race = await createRace(await loadNodeRoad(track), kart, settings);
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of lines) {
  try {
    const message = JSON.parse(line);
    const { cruise } = message;
    if (!Number.isFinite(cruise) || cruise < 80 || cruise > 200) {
      throw new RangeError('无效训练速度。');
    }
    let edges;
    race.onEdges = message.capture ? (time, values) => edges.push(...values.map(e => [time, e.action, Number(e.down)])) : undefined;
    if (message.capture) edges = [];
    if (message.operation === 'demo') {
      const { replayKeys } = await import('./recording.mjs');
      const { configuration } = message.recording;
      if (configuration.track !== track || configuration.kart !== kart || configuration.engineGrade !== race.engineGrade) {
        throw new RangeError('参考按键与当前图车或引擎等级不一致。');
      }
      race.reset();
      const frames = [];
      let state = replayKeys(race, message.recording, (mask, _, frame) => {
        if (frame.crashes) return false;
        frames.push([race.fullObservation(), mask]);
      });
      process.stdout.write(JSON.stringify({ frames, state }) + '\n');
      continue;
    } else if (message.operation === 'reset') {
      race.reset();
    } else if (message.operation === 'step' || message.operation === 'drive') {
      const { ticks, offset, pressed } = message;
      if (!Number.isInteger(ticks) || ticks < 1 || ticks > 64 ||
          (message.operation === 'step' && (!Number.isFinite(offset) || Math.abs(offset) > 50))) {
        throw new RangeError('无效仿真步数或训练速度。');
      }
      for (let tick = 0; tick < ticks && !race.finished; tick += 1) {
        if (message.operation === 'drive') race.step(pressed);
        else race.followCourse(offset, cruise);
      }
    } else {
      throw new RangeError('未知仿真操作。');
    }
    const observation = message.full === true ? race.fullObservation() : race.observation(cruise);
    process.stdout.write(JSON.stringify({ state: race.state(), observation, telemetry: race.telemetry,
      lapTarget: race.lapTarget, raceMode, trackHash, kartHash, edges }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n');
  }
}
