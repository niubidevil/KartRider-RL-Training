import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyPhysics, originalPhysics, protocolDifferences, protocolIdentity, readProtocol } from '../web-sim/protocol.mjs';
import { keyRecording } from '../web-sim/recording-format.mjs';
import { normalizeRaceRecord } from '../web-sim/race-records.mjs';

const hash = digit => digit.repeat(64);
const race = {
  gameRevision: 'a'.repeat(40), resourceVersion: 'p3553', track: 'village_R01', trackHash: hash('b'),
  kart: 373, kartHash: hash('c'), vehicleProfileHash: hash('d'), raceMode: 'time-attack', laps: 2,
  engineGrade: 5, physics: originalPhysics, physicsFrameMs: 16,
  inputMap: 'ordered-edges-v1', startRule: 'command-first-v1', nitroInventory: true,
};
const policy = {
  raceId: protocolIdentity('race', race).id, observation: ['speed', 'heading'],
  actionTableHash: hash('e'), actionHeads: [48], decisionMs: 64, normalization: 'none', inference: 'onnx-v1',
};
const evaluation = {
  raceId: policy.raceId, policyId: protocolIdentity('policy', policy).id,
  scenarioSetHash: hash('f'), scoringRule: 'paired-v1', marginMs: 50,
};

test('identity is stable and detects semantic protocol changes', () => {
  const examples = [
    ['race', race, { gameRevision: 'f'.repeat(40), trackHash: hash('1'), kartHash: hash('2'),
      physics: legacyPhysics, vehicleProfileHash: hash('3') }],
    ['policy', policy, { actionTableHash: hash('1'), decisionMs: 32, observation: ['heading', 'speed'] }],
    ['evaluation', evaluation, { scenarioSetHash: hash('1'), marginMs: 51 }],
  ];
  for (const [kind, fields, alternatives] of examples) {
    const identity = protocolIdentity(kind, fields);
    assert.deepEqual(protocolIdentity(kind, Object.fromEntries(Object.entries(fields).reverse())), identity);
    assert.deepEqual(readProtocol(kind, identity), identity);
    for (const [key, value] of Object.entries(alternatives)) {
      assert.deepEqual(protocolDifferences(identity, protocolIdentity(kind, { ...fields, [key]: value })), [key]);
      assert.throws(() => readProtocol(kind, { ...identity, definition: { ...fields, [key]: value } }), /内容不符/);
    }
    const legacy = readProtocol(kind, undefined, 'old-v1');
    assert.equal(legacy.definition, null);
    assert.deepEqual(protocolDifferences(identity, legacy), ['protocol']);
    assert.throws(() => readProtocol(kind, null, 'old-v1'));
  }
});

test('record import preserves valid identity and rejects inconsistent declarations', () => {
  const original = keyRecording({ ...race, startBoost: true }, [], 'timeout', 32);
  const identity = protocolIdentity('race', race);
  assert.equal(normalizeRaceRecord(original).raceProtocol, undefined);
  const tagged = normalizeRaceRecord({ ...original, raceProtocol: identity });
  assert.deepEqual(normalizeRaceRecord(tagged), tagged);
  assert.throws(() => normalizeRaceRecord({ ...original, raceProtocol: identity,
    configuration: { ...original.configuration, trackHash: hash('1') } }), /trackHash/);
});
