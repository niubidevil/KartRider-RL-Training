import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { prepareTrackRuntime } from '../web-sim/prepare-track-runtime.mjs';
import { registerGameImports } from '../web-sim/game-version.mjs';

const root = resolve(process.argv[2] ?? '.runtime/refactor-baseline');
process.env.PPKDC_RESOURCE_REGISTRY = join(root, 'resources');
const read = async name => JSON.parse(await readFile(join(root, name), 'utf8'));
const sha = data => createHash('sha256').update(data).digest('hex');
await prepareTrackRuntime();
registerGameImports();
const { createRace } = await import('../web-sim/kartsim.mjs');
const { loadNodeRoad } = await import('../web-sim/load-node.mjs');
const { keyReplay } = await import('../web-sim/recording.mjs');
const { requireSelection, vehicleById } = await import('../web-sim/race-catalog.mjs');
const { checkRaceConfiguration } = await import('../web-sim/recording-format.mjs');

async function replay(record, expected) {
  const config = record.configuration;
  const selection = requireSelection(config);
  checkRaceConfiguration(record, selection);
  const kart = vehicleById(config.kart);
  const race = await createRace(await loadNodeRoad(config.track), config.kart, {
    engineGrade: config.engineGrade, startBoost: config.startBoost, nitroInventory: config.nitroInventory,
    vehicleData: kart.custom ? { spec: kart.physics, visual: kart.visual, dimensions: kart.dimensions } : undefined,
  });
  try {
    const playback = keyReplay(race, record);
    const digest = createHash('sha256');
    let state = race.state();
    let firstDivergence = null;
    let firstCrash = null;
    let events = 0;
    while (!playback.done(state)) {
      state = playback.step(state, (_mask, edges) => { events += edges.length; });
      digest.update(JSON.stringify(state) + '\n');
      const { x, y, z } = state.position;
      const velocity = race.kart.body.linearVelocity;
      const actual = [x, y, z, velocity.x, velocity.y, velocity.z];
      const sample = expected?.[state.ticks - 1]?.state;
      if (sample && firstDivergence === null && actual.some((value, i) => value !== sample[i])) {
        firstDivergence = { tick: state.ticks, inputTimeMs: state.timeMs - 16, actual, expected: sample.slice(0, 6) };
      }
      if (state.crashes && firstCrash === null) firstCrash = state.timeMs;
    }
    return { selection, ticks: state.ticks, timeMs: state.timeMs, finished: state.finished,
      lap: state.lap, section: state.section, crashes: state.crashes, firstCrash, events,
      sha256: digest.digest('hex'), firstDivergence };
  } finally {
    race.dispose();
  }
}

const legacy = {};
for (const name of ['one-lap', 'two-laps', 'three-laps']) {
  const record = await read(name + '.json');
  const result = await replay(record);
  assert.equal(result.finished, true);
  assert.equal(result.lap - 1, record.configuration.laps);
  assert.equal(result.timeMs, record.durationMs);
  assert.equal(result.crashes, record.crashes);
  assert.equal(result.section, record.section);
  assert.equal(result.events, record.edges.length);
  legacy[name] = result;
}

const source = await read('reference-edges.json');
const reference = await read('reference/converted.json');
const recomputed = await read('reference/recomputed.json');
assert.equal(source.edges.length, 2666);
assert.equal(reference.ticks.length, 5770);
assert.deepEqual(recomputed.ticks, reference.ticks);
const legacyReference = await replay(source, reference.ticks);
assert.equal(legacyReference.events, 2666);
assert.equal(legacyReference.timeMs, 92320);
assert.equal(legacyReference.finished, false);
assert.ok(legacyReference.firstDivergence);
const report = { node: process.version, legacy, legacyReference,
  reference: { physicalMs: 92320, displayMs: 92304, ticks: reference.ticks.length,
    trajectorySha256: sha(JSON.stringify(reference.ticks)) } };
await writeFile(join(root, 'replay-results.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
