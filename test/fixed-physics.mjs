import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { prepareTrackRuntime } from '../web-sim/prepare-track-runtime.mjs';
import { registerGameImports } from '../web-sim/game-version.mjs';
import { originalPhysics } from '../web-sim/recording-format.mjs';

const area = resolve(process.argv[2] ?? '.runtime/refactor-baseline');
await prepareTrackRuntime();
registerGameImports();
const [{ createRace }, { loadNodeRoad }, { keyReplay }, { loadVehicleProfile }] = await Promise.all([
  import('../web-sim/kartsim.mjs'), import('../web-sim/load-node.mjs'),
  import('../web-sim/recording.mjs'), import('../web-sim/vehicle-profile.mjs'),
]);
const record = JSON.parse(await readFile(join(area, 'reference-edges.json'), 'utf8'));
const reference = JSON.parse(await readFile(join(area, 'reference/converted.json'), 'utf8')).ticks;
const { track, kart, engineGrade } = record.configuration;
const profile = await loadVehicleProfile(kart);
const race = await createRace(await loadNodeRoad(track), kart, { physics: originalPhysics, vehicleData: profile, engineGrade });
const digest = createHash('sha256');
let state = race.state();
let events = 0;
let inventoryFrames = 0;
let pulses = 0;
const startCommands = [];
let lastSlot = 0;
let slotTransitions = 0;
const originalInventory = race.kart.updateModeInventory.bind(race.kart);
race.kart.updateModeInventory = () => { inventoryFrames += 1; return originalInventory(); };
try {
  const replay = keyReplay(race, record);
  while (!replay.done(state)) {
    state = replay.step(state, (_mask, ordered, previous) => {
      if (previous.timeMs === 64 || previous.timeMs === 80) startCommands.push(ordered);
      const actions = ordered.map(event => event.action);
      if (new Set(actions).size !== actions.length) pulses += 1;
      events += ordered.length;
    });
    const expected = reference[state.ticks - 1].state;
    const { x, y, z } = state.position;
    const velocity = race.kart.body.linearVelocity;
    const actual = [x, y, z, velocity.x, velocity.y, velocity.z];
    assert.deepEqual(actual, expected.slice(0, 6), 'First mismatch at tick ' + state.ticks);
    if (race.kart.runtime.animationSlot !== lastSlot) slotTransitions += 1;
    lastSlot = race.kart.runtime.animationSlot;
    digest.update(JSON.stringify(actual) + '\n');
  }
  assert.deepEqual(startCommands, [[{ action: 2, down: false }], [{ action: 0, down: true }, { action: 2, down: true }]]);
  assert.equal(events, 2666);
  assert.equal(inventoryFrames, 5770);
  assert.ok(pulses > 0 && slotTransitions > 0);
  assert.equal(state.ticks, 5770);
  assert.equal(state.timeMs, 92320);
  assert.equal(state.lap, 3);
  assert.equal(state.finished, true);
  assert.equal(state.crashes, 0);
  const result = { events, inventoryFrames, pulseFrames: pulses, slotTransitions, finish: state,
    positionAndVelocitySha256: digest.digest('hex'), firstDivergence: null };
  await writeFile(join(area, 'fixed-physics.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
} finally {
  race.dispose();
}
