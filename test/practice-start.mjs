import assert from 'node:assert/strict';
import { prepareTrackRuntime } from '../web-sim/prepare-track-runtime.mjs';
import { claimShortcut, courseShortcuts } from '../web-sim/practice-start.mjs';

await prepareTrackRuntime();
const [{ createRace }, { loadNodeRoad }, { buildStandings }] = await Promise.all([
  import('../web-sim/kartsim.mjs'), import('../web-sim/load-node.mjs'), import('../web-sim/race-standings.mjs'),
]);
const race = await createRace(await loadNodeRoad('village_R01'), 373);
try {
  const first = race.reset({ kind: 'mid', seed: 23 });
  assert.equal(first.lap, 1);
  assert.ok(first.distance > 0);
  assert.deepEqual(race.reset({ kind: 'mid', seed: 23 }), first);
  const section = first.section;
  let current = first;
  for (let i = 0; i < 3000 && current.section === section; ++i) current = race.followCourse(0, 140);
  assert.notEqual(current.section, section);
  assert.ok(current.distance > first.distance);
  const recovered = race.resetToActiveSection();
  assert.equal(recovered.section, current.section);
  assert.equal(recovered.lap, current.lap);
  assert.ok(recovered.distance >= first.distance);
  assert.ok(recovered.speedKmh < 1);
  assert.equal(race.reset({ kind: 'focus', seed: 9, section }).section, section);
  assert.throws(() => race.reset({ kind: 'focus', seed: 0, section: 9999 }), /练习起点/);
  assert.equal(race.reset().practice, undefined);
} finally {
  race.dispose();
}

const sections = [[20, [1, 2]], [40, [3]], [10, [3]], [30, [0]]]
  .map(([length, outgoing]) => ({ length, outgoing: outgoing.map(section => ({ section })) }));
const shortcuts = courseShortcuts({ sections, firstSection: 0 });
assert.equal(shortcuts.get(0), 2);
const claimed = new Set();
const gate = (lap, to, distance) => claimShortcut(shortcuts, claimed, { lap, section: 0, distance: 10 },
  { lap, section: to, distance });
assert.equal(gate(1, 1, 20), false);
assert.equal(gate(1, 2, 20), true);
assert.equal(gate(1, 2, 20), false);
assert.equal(gate(2, 2, 20), true);
assert.equal(gate(3, 2, 8), false);
const standings = buildStandings([], [], 'b506105df7f7891520296afed2d97b8eb62cf06d', [{
  configuration: { track: 'village_R01', kart: 373, practice: { section: 1 } }, timeMs: 16000,
}]);
assert.deepEqual(standings.bestRaces, []);
console.log('Mid-race start, seed, sector crossing, reset, shortcut credit and official race exclusion passed.');
