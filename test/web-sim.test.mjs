import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareTrackRuntime } from '../web-sim/prepare-track-runtime.mjs';
import { registerGameImports } from '../web-sim/game-version.mjs';
import { requireTrack } from '../web-sim/race-catalog.mjs';
import { observationFields } from '../web-sim/observations.mjs';
import { techniqueFields } from '../web-sim/technique-metrics.mjs';

await prepareTrackRuntime();
registerGameImports();
const { controls, createRace, Race, tickMs } = await import('../web-sim/kartsim.mjs');
const { loadNodeRoad } = await import('../web-sim/load-node.mjs');

const road = await loadNodeRoad();

test('KartSim real track starts, follows its official route and finishes two laps', () => {
  const race = new Race(road);
  const initial = race.state();
  const fields = observationFields(true, { extendedObservation: true, detailedObservation: true });
  const finishDistance = fields.indexOf('finish-distance');
  const lastLap = fields.indexOf('last-lap');
  const startingObservation = race.fullObservation(true, true);
  let finalLapObservation;
  let result = initial;
  for (let i = 0; i < 25_000 && !result.finished; i += 1) {
    result = race.followCourse(0, 150);
    if (result.lap === 2 && !finalLapObservation) finalLapObservation = race.fullObservation(true, true);
  }
  assert.equal(result.finished, true);
  assert.equal(result.lap, 3);
  assert.ok(result.distance > 6900);
  assert.equal(result.crashes, 0);
  assert.equal(result.timeMs, result.ticks * tickMs);
  assert.equal(startingObservation[lastLap], 0);
  assert.equal(finalLapObservation[lastLap], 1);
  assert.ok(finalLapObservation[finishDistance] > 0 && finalLapObservation[finishDistance] < startingObservation[finishDistance]);
  assert.equal(race.fullObservation(true, true)[finishDistance], 0);
  assert.deepEqual(race.step(0), result);
  assert.deepEqual(race.reset(), initial);
});

test('reset reproduces fixed-input states and rejects contradictory pedals', () => {
  const race = new Race(road);
  const trace = () => Array.from({ length: 300 }, (_, tick) => race.step(
    controls.throttle | (tick >= 100 && tick < 145 ? controls.left : 0),
  ));
  const first = trace();
  assert.ok(first[299].distance > 20);
  assert.throws(() => race.step(controls.throttle | controls.brake), RangeError);
  race.reset();
  assert.deepEqual(trace(), first);
});

test('114-input policies see the two distinct small-boost timers with or without recording', () => {
  const settings = { extendedObservation: true, detailedObservation: true, techniqueObservation: true };
  const fields = observationFields(true, settings);
  const options = fields.indexOf('mini-boost-window');
  const remaining = fields.indexOf('mini-boost-remaining');
  const observed = capture => {
    const race = new Race(road, undefined, undefined, settings);
    try {
      if (capture) race.monitorTechniques();
      const initial = race.fullObservation(true, true);
      race.kart.runtime.driftLifecycleB50 = 0.5;
      race.step(0);
      const eligible = race.fullObservation(true, true);
      race.step(controls.throttle);
      const fired = race.fullObservation(true, true);
      race.reset();
      assert.deepEqual(race.fullObservation(true, true), initial);
      return [initial, eligible, fired];
    } finally { race.dispose(); }
  };
  const vectors = observed(false);
  assert.deepEqual(observed(true), vectors);
  const [initial, eligible, fired] = vectors;
  assert.equal(initial.length, 114);
  assert.equal(initial.slice(fields.indexOf('bend-straight'), fields.indexOf('bend-exit') + 1).reduce((a, b) => a + b), 1);
  assert.equal(initial[options], 0);
  assert.equal(initial[remaining], 0);
  assert.ok(eligible[options] > 0 && eligible[remaining] === 0);
  assert.ok(fired[options] === 0 && fired[remaining] > 0);
});

test('driving straight hits the wall and missed route gates cannot complete the race', () => {
  const race = new Race(road);
  const initial = race.state();
  const fields = observationFields(true, { extendedObservation: true, detailedObservation: true });
  const wallContactIndex = fields.indexOf('wall-contact');
  const angle = techniqueFields.indexOf('wallContactAngle');
  const loss = techniqueFields.indexOf('wallSpeedLoss');
  const contacts = [];
  race.monitorTechniques((_, row) => {
    if (row[angle] != null) contacts.push(row);
  });
  let observedContact = false;
  let result = initial;
  for (let i = 0; i < 5000; i += 1) {
    result = race.step(controls.throttle);
    if (result.ticks % 4 === 0 && !observedContact) {
      observedContact = race.fullObservation(true, true, 4)[wallContactIndex] === 1;
    }
  }
  assert.equal(observedContact, true);
  assert.ok(contacts.length > 0);
  assert.ok(contacts.every(row => row[angle] >= 0 && row[angle] <= 90 && row[loss] >= 0));
  assert.ok(result.crashes > 0);
  assert.equal(result.finished, false);
  assert.ok(result.lap < 3);
  assert.deepEqual(race.reset(), initial);
});

test('vehicle specs change the dynamics and a bundled Rho5 road uses its own lap count', async () => {
  const alternate = await loadNodeRoad('china_R11');
  const justice = new Race(alternate, 373);
  const ranger = new Race(alternate, 1466);
  assert.deepEqual(justice.state().position, ranger.state().position);
  for (let tick = 0; tick < 255; tick += 1) {
    justice.step(controls.throttle);
    ranger.step(controls.throttle);
  }
  assert.notEqual(justice.state().speedKmh, ranger.state().speedKmh);
  ranger.reset();
  while (!ranger.finished && ranger.ticks < 30_000) ranger.followCourse(0, 150);
  assert.equal(ranger.state().lap, 2);
  assert.equal(ranger.state().timeMs, 243_248);
});

test('moving roads, obstacle pairing and track events survive a deterministic full race and reset', async () => {
  const race = await createRace(await loadNodeRoad('abyss_I02'));
  try {
    assert.equal(race.track.data.movingRoadTriangles.length, 4);
    assert.equal(race.track.data.obstacleAnimators.length, 2);
    assert.equal(race.track.data.eventRuntimes.length, 3);
    const start = race.state();
    const trace = () => Array.from({ length: 270 }, () => race.followCourse(0, 150));
    const first = trace();
    assert.deepEqual(race.reset(), start);
    assert.deepEqual(trace(), first);
    while (!race.finished && race.ticks < 30_000) race.followCourse(0, 150);
    assert.equal(race.state().timeMs, 199_520);
    assert.equal(race.state().lap, 4);
    assert.equal(race.finished, true);
  } finally {
    race.dispose();
  }
});

test('the old factory circuit loads its rail rule table and active spring traps', async () => {
  const race = await createRace(await loadNodeRoad('factory_I02_old'));
  try {
    assert.ok(race.track.data.railConfig.records.length > 0);
    assert.ok(race.runtime.traps.source.hazards.some(hazard => hazard.kind === 'forceZone'));
    while (!race.finished && race.ticks < 30_000) race.followCourse(0, 150);
    assert.equal(race.finished, true);
  } finally {
    race.dispose();
  }
});

test('all seven arena practice routes complete one lap through their original eight gates', async () => {
  const courses = [
    ['forest_B01', 'RoadObj01', 13_728], ['ice_B01', 'RoadObj01', 13_744],
    ['village_B01', 'RoadObj01', 13_728], ['village_B02', 'RoadObj01', 13_728],
    ['village_B03', 'RoadObj01', 13_728], ['village_B04', 'RoadObj01', 13_712],
    ['village_F01', 'RoadObj03', 31_360],
  ];
  for (const [id, source, time] of courses) {
    assert.equal(requireTrack(id).practice.road, source);
    const race = await createRace(await loadNodeRoad(id));
    try {
      const sectors = [];
      while (!race.finished && race.ticks < 4000) {
        const frame = race.followCourse(0, 150);
        if (frame.lap === 1 && sectors.at(-1) !== frame.section) sectors.push(frame.section);
      }
      assert.equal(race.finished, true, id);
      assert.equal(race.state().timeMs, time, id);
      assert.deepEqual(sectors, [0, 1, 2, 3, 4, 5, 6, 7], id);
    } finally {
      race.dispose();
    }
  }
});

test('unusable flag and deathmatch routes are rejected before a job can load them', () => {
  for (const id of ['factory_D01', 'god_D01', 'ice_D01', 'northeu_D01']) {
    assert.throws(() => requireTrack(id), /以击倒得分或时限结算/);
  }
  for (const id of ['forest_F01', 'ice_F01__xmas', 'sword_F01']) {
    assert.throws(() => requireTrack(id), /路线在赛段.+断开/);
  }
  assert.throws(() => requireTrack('tomb_F01'), /没有外围检查门/);
});
