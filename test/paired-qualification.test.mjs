import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedQualification } from '../web-sim/paired-qualification.mjs';
import { qualificationScenarios } from '../web-sim/race-scenarios.mjs';

const digest = number => number.toString(16).padStart(64, '0');
const rows = (timeMs, trajectoryOffset, crashes = 0) => qualificationScenarios.map(({ id }, index) => ({
  scenario: id, outcome: 'finished', lap: 3, timeMs, crashes, startHash: digest(index),
  trajectoryHash: digest(index + trajectoryOffset),
}));
const base = rows(200_000, 100);

test('qualifies by median paired improvement with a deterministic margin', () => {
  const candidate = rows(199_936, 200);
  const report = pairedQualification(candidate, base, 2);
  assert.equal(report.accepted, true);
  assert.equal(report.improvementMs, 64);
  assert.equal(report.pairs.length, 20);
  assert.deepEqual(pairedQualification([...candidate].reverse(), [...base].reverse(), 2), report);
  assert.deepEqual(pairedQualification(rows(199_968, 200), base, 2).issues, ['speed-margin']);
  assert.deepEqual(pairedQualification(rows(199_936, 200, 1), base, 2).issues, ['collision-regression']);
});

test('rejects missing, repeated, mismatched or illegal scenarios', () => {
  const result = rows(199_936, 200);
  assert.ok(pairedQualification(result.slice(1), base, 2).issues.includes('invalid-scenarios'));
  const [first, second, ...rest] = result;
  for (const changes of [{ scenario: first.scenario }, { startHash: first.startHash },
    { trajectoryHash: first.trajectoryHash }, { startHash: digest(300) }, { lap: 2 }]) {
    const report = pairedQualification([first, { ...second, ...changes }, ...rest], base, 2);
    assert.equal(report.accepted, false);
    assert.ok(report.issues.includes('invalid-scenarios'));
  }
});

test('19 finish quorum also checks comparable finishes and unpaired failures', () => {
  const candidate = rows(199_936, 200);
  candidate[0] = { ...candidate[0], outcome: 'stalled', lap: 1 };
  const unmatched = pairedQualification(candidate, base, 2);
  assert.deepEqual(unmatched.controlOnlyFinished, [base[0].scenario]);
  assert.deepEqual(unmatched.issues, ['finish-regression']);
  const control = [...base];
  control[0] = { ...control[0], outcome: 'timeout', lap: 2 };
  assert.equal(pairedQualification(candidate, control, 2).accepted, true);
  candidate[1] = { ...candidate[1], outcome: 'timeout', lap: 2 };
  assert.ok(pairedQualification(candidate, control, 2).issues.includes('finish-quorum'));
});
