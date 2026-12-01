import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gameRevision, registerGameImports } from '../web-sim/game-version.mjs';
import { pinnedGameRevision } from '../web-sim/recording-format.mjs';
import { legacyPhysics } from '../web-sim/protocol.mjs';

const baseline = resolve(process.argv[2] ?? '.runtime/refactor-baseline');
process.env.PPKDC_RESOURCE_REGISTRY = resolve(baseline, 'resources');
registerGameImports();
const { loadVehicleProfile } = await import('../web-sim/vehicle-profile.mjs');
const [zenith, justice, sameZenith] = await Promise.all([
  loadVehicleProfile(1587), loadVehicleProfile(373), loadVehicleProfile(1587),
]);
assert.equal(sameZenith, zenith);
assert.equal(zenith.gameRevision, gameRevision);
assert.equal(justice.gameRevision, gameRevision);
assert.equal(zenith.engineGrade, 9);
assert.equal(justice.engineGrade, 5);
assert.match(justice.parameterPath, /justice_Z7GT\/param@cn\.xml$/);
assert.equal(justice.body.DriftMaxGauge, '-550');
assert.equal(justice.body.TransformTime, '100');
assert.deepEqual(justice.clipMs, { 0: 1000, 1: 1000, 2: 1000, 3: 1000 });
assert.equal(justice.dimensions.rawHalfWidth, 0.9800000190734863);
assert.equal(justice.dimensions.rawHalfLength, 1.1796751022338867);
const fixture = await loadVehicleProfile(373, { physics: legacyPhysics });
assert.equal(fixture.source, 'fixture');
assert.notEqual(fixture.profileHash, justice.profileHash);
const custom = await loadVehicleProfile(2000000001);
assert.equal(custom.source, 'custom');
assert.ok(custom.dimensions.rawHalfWidth > 0);
await assert.rejects(loadVehicleProfile(373, { expectedHash: '0'.repeat(64) }), /车型内容/);
await assert.rejects(loadVehicleProfile(2_000_000_000), /未登记/);
if (gameRevision === pinnedGameRevision) {
  const reference = JSON.parse(await readFile(resolve(baseline, 'reference/kart-profiles.json'), 'utf8')).profiles['1587'];
  assert.deepEqual(zenith.visual, reference.visual);
  assert.deepEqual(zenith.dimensions, reference.box);
  assert.deepEqual(zenith.clipMs, reference.clipMs);
  assert.deepEqual(zenith.body, reference.body);
} else {
  const hash = JSON.parse(await readFile(resolve(baseline, 'replay-results.json'), 'utf8')).legacy['two-laps'].selection.kartHash;
  await assert.rejects(loadVehicleProfile(373, { expectedHash: hash }), /车型内容/);
}
console.log(gameRevision, 'vehicle profiles', zenith.profileHash, justice.profileHash);
