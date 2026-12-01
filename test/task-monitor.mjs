import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bestOfficial, officialRaces, taskMonitor, taskPace } from '../web-sim/task-monitor.mjs';
import { trainingJobs } from '../web-sim/jobs.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'ppkdc-task-monitor-'));
const directory = join(scratch, 'runs', 'example');
const state = join(scratch, 'jobs');
const save = (file, value) => writeFileSync(file, JSON.stringify(value));
try {
  mkdirSync(state, { recursive: true });
  const generations = [];
  for (let round = 1; round <= 13; round++) {
    const step = round * 256;
    const generation = String(step).padStart(12, '0') + '-aaaaaaaa';
    const folder = join(directory, 'generations', generation);
    const raceRecord = 'eval-' + generation.slice(0, 12) + '-000-aaaaaaaa';
    mkdirSync(join(folder, 'records'), { recursive: true });
    writeFileSync(join(folder, 'checkpoint.zip'), 'checkpoint');
    writeFileSync(join(folder, 'policy.zip'), 'policy');
    save(join(folder, 'policy.json'), { format: 'ppkdc-full-v1' });
    const race = { outcome: round === 13 ? 'stalled' : 'finished', timeMs: 10_000 + round * 100,
      crashes: round, distance: round === 13 ? 400 : 1200, raceRecord };
    if (round === 1) Object.assign(race, { endNitro: 0, endGauge: 0, final500Ms: 4300 });
    save(join(folder, 'evaluation.json'), { steps: step, config: { updateSeconds: round * 2 },
      candidate: [{ outcome: 'finished', timeMs: 1, scenario: 'debug-a' }], standard: { candidate: race } });
    save(join(folder, 'records', raceRecord + '.json'), race);
    generations.push(generation);
  }
  const index = { version: 1, generations, latest: generations.at(-1), fastest: null };
  save(join(directory, 'publication.json'), index);
  const excluded = id => id.includes(generations[0].slice(0, 12));
  const sample = taskMonitor(directory, index, excluded);
  assert.equal(sample.best.generation, generations[0]);
  assert.equal(sample.best.recordAvailable, false);
  assert.equal(sample.best.endNitro, 0);
  assert.equal(sample.best.endGauge, 0);
  assert.equal(sample.best.final500Ms, 4300);
  assert.equal(sample.last.outcome, 'stalled');
  assert.equal(sample.last.endNitro, undefined);
  assert.equal(sample.last.canRetest, true);
  assert.equal(sample.farthest.generation, sample.last.generation);
  assert.equal(sample.recent.length, 10);
  assert.equal(sample.recent[0].steps, 4 * 256);
  assert.equal(sample.recent.at(-1).outcome, 'stalled');
  assert.deepEqual(sample.exports, { best: true, last: true });
  assert.equal(sample.driverReady, false);
  assert.equal(bestOfficial(directory).generation, generations[0]);
  const updates = [{ event: 'update', steps: 256, physicalSteps: 1520, samples: 256, stepsPerSecond: 128,
    sessionSeconds: 2, trainingElapsedSeconds: 2, completedRaces: 2 }, {
    event: 'update', steps: 512, physicalSteps: 1600, samples: 256, stepsPerSecond: 128, sessionSeconds: 4,
    trainingElapsedSeconds: 4, completedRaces: 4 }];
  const launch = '2026-12-01T01:00:00Z';
  const job = { name: 'example', fastestOnly: true, trainingSeconds: 1000, policyMode: 'full', settings: { nSteps: 256 } };
  const time = Date.parse(launch);
  const pace = taskPace(job, updates, time);
  assert.equal(pace.stage, 1);
  assert.equal(taskPace({ resume: 'older' }, [], null).stage, 2);
  assert.equal(pace.pace.speedup, 12.8);
  assert.equal(pace.pace.drivenHours, 3120 * 16 / 3_600_000);
  assert.equal(pace.pace.nextRaceAt, time + 40_000);
  assert.equal(taskPace({ ...job, trainingSeconds: 7 }, updates, time).pace.nextRaceAt, time + 7000);
  assert.equal(taskPace({ ...job, targetRaces: 5 }, updates, time).pace.nextRaceAt, time + 5000);
  save(join(state, 'example.json'), job);
  writeFileSync(join(state, 'example.log'), [
    { event: 'launch', time: launch }, { event: 'start', steps: 0, startSteps: 0 }, ...updates,
    { event: 'complete', steps: 512 },
  ].map(row => JSON.stringify(row)).join('\n'));
  const [listed] = trainingJobs(scratch, '', state).list(excluded);
  assert.equal(listed.createdAt, launch);
  assert.equal(listed.monitor.best.timeMs, 10_100);
  assert.equal(listed.monitor.pace.nextRaceAt, pace.pace.nextRaceAt);
  const legacy = join(scratch, 'runs', 'legacy');
  mkdirSync(legacy);
  save(join(legacy, 'evaluation.json'), { candidate: [{ outcome: 'finished', timeMs: 1 }] });
  assert.deepEqual(officialRaces(legacy), []);
  writeFileSync(join(legacy, 'checkpoint.zip'), 'checkpoint');
  assert.deepEqual(taskMonitor(legacy).exports, { best: false, last: true });
  console.log('正式测跑、近十场、历史计时、模型与回放可用性通过。');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
