import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { raceRecords } from '../web-sim/race-records.mjs';
import { keyRecording, pinnedGameRevision } from '../web-sim/recording-format.mjs';
import { buildStandings } from '../web-sim/race-standings.mjs';
import { trainingJobs } from '../web-sim/jobs.mjs';

const root = resolve('.runtime');
const scratch = await mkdtemp(join(root, 'archive-test-'));
assert.equal(dirname(scratch), root);
const runs = join(scratch, 'runs');
const data = join(runs, 'sample');
const episodes = join(data, 'records');
const uploads = join(runs, '_imported-records');
const state = join(scratch, 'jobs');
const records = raceRecords(runs, uploads);
try {
  await mkdir(episodes, { recursive: true });
  const selection = { track: 'village_R01', kart: 373, engineGrade: 5, laps: 2, gameRevision: pinnedGameRevision };
  const first = { ...keyRecording(selection, [[0, 2, 1]], 'finished', 96), stage: 'evaluation' };
  const second = { ...keyRecording(selection, [[0, 2, 1]], 'finished', 112), stage: 'evaluation' };
  const names = ['eval-000000005120-001-a19a54bb', 'eval-000000005120-002-a19a54bb'];
  const ids = names.map(name => 'local~sample~' + name);
  await Promise.all([first, second].map((record, index) =>
    writeFile(join(episodes, names[index] + '.json'), JSON.stringify(record))));
  await writeFile(join(data, 'evaluation.json'), JSON.stringify({ candidate: names.map(raceRecord => ({ raceRecord })) }));
  await writeFile(join(data, 'keys.json'), JSON.stringify([first, second]));
  assert.equal((await records.list('sample', 0)).total, 2);
  assert.equal((await records.record(ids[0])).durationMs, first.durationMs);
  const fastest = async () => buildStandings([], [], pinnedGameRevision, await records.localFinishes(),
    await records.removedIds()).bestRaces[0]?.time;
  assert.equal(await fastest(), 96);
  assert.equal(await records.remove(ids[0]), true);
  assert.equal(await records.record('legacy~sample~0'), null);
  await assert.rejects(access(join(episodes, names[0] + '.json')), { code: 'ENOENT' });
  assert.deepEqual((await records.evaluationKeys('sample')).map(row => row.durationMs), [112]);
  assert.equal(await fastest(), 112);
  assert.equal(await records.remove('legacy~sample~1'), true);
  assert.equal((await records.list('sample', 0)).total, 0);
  assert.equal(await fastest(), undefined);
  const [shared] = await records.save(first);
  assert.deepEqual(await records.save(first), [shared]);
  assert.equal(await records.remove(shared), true);
  assert.equal((await records.list(null, 0, true)).total, 0);

  const retentionRuns = join(scratch, 'retention');
  const retentionUploads = join(retentionRuns, '_imported-records');
  const retained = raceRecords(retentionRuns, retentionUploads);
  const evaluations = join(retentionRuns, 'modern', 'evaluation.json');
  const duplicate = join(retentionRuns, 'modern', 'keys.json');
  const genuineLegacy = join(retentionRuns, 'old', 'keys.json');
  const recent = join(retentionRuns, 'modern', 'records', names[0] + '.json');
  const failed = join(retentionRuns, 'modern', 'records', 'train-000000005122-aaaaaaaa.json');
  const unfinished = { ...second, outcome: 'timeout' };
  async function writeAt(file, value, age) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(value));
    await utimes(file, age, age);
  }
  await writeAt(genuineLegacy, [unfinished, first, unfinished], 100);
  await writeAt(evaluations, { candidate: [{ raceRecord: names[0], timeMs: first.durationMs }] }, 200);
  await writeAt(duplicate, [first], 200);
  await writeAt(recent, first, 200);
  await writeAt(failed, unfinished, 300);
  assert.equal((await retained.list(null, 0)).total, 5);
  assert.deepEqual(await retained.retention(), { maxRecords: null, finishedOnly: false });
  assert.deepEqual(await retained.setRetention({ maxRecords: null, finishedOnly: true }),
    { maxRecords: null, finishedOnly: true, removed: 3 });
  assert.equal((await retained.record('legacy~old~1')).durationMs, 96);
  assert.equal(await retained.record('legacy~old~0'), null);
  await assert.rejects(access(failed), { code: 'ENOENT' });
  await assert.rejects(access(duplicate), { code: 'ENOENT' });
  assert.deepEqual((await retained.evaluationKeys('modern')).map(row => row.edges), [first.edges]);
  assert.deepEqual(await retained.save(unfinished), []);
  const [newImport] = await retained.save(second);
  assert.ok(newImport);
  assert.deepEqual(await retained.setRetention({ maxRecords: 2, finishedOnly: true }),
    { maxRecords: 2, finishedOnly: true, removed: 1 });
  await assert.rejects(access(genuineLegacy), { code: 'ENOENT' });
  const restarted = raceRecords(retentionRuns, retentionUploads);
  assert.deepEqual(await restarted.retention(), { maxRecords: 2, finishedOnly: true });
  await assert.rejects(restarted.setRetention({ maxRecords: 0, finishedOnly: true }), TypeError);
  assert.equal((await restarted.retention()).maxRecords, 2);
  await writeAt(failed, first, 400);
  assert.equal(await restarted.sweep(), 1);
  assert.equal((await restarted.list(null, 0)).total, 2);
  await assert.rejects(access(recent), { code: 'ENOENT' });
  assert.deepEqual(await restarted.evaluationKeys('modern'), []);
  await access(evaluations);
  assert.ok((await readdir(retentionUploads)).every(name => name.endsWith('.json')));

  const jobs = trainingJobs(process.cwd(), process.execPath, state, runs);
  await writeFile(join(data, 'policy.json'), '{}');
  await writeFile(join(data, 'checkpoint.zip'), 'test');
  await writeFile(join(state, 'sample.json'), JSON.stringify({ name: 'sample', queued: true }));
  await assert.rejects(records.removeRun('sample', jobs.removeModel), { statusCode: 409 });
  const log = join(state, 'sample.log');
  await writeFile(join(state, 'sample.json'), JSON.stringify({ name: 'sample', steps: 64 }));
  await writeFile(log, JSON.stringify({ event: 'episode', steps: 64, outcome: 'finished', timeMs: 96,
    raceRecord: names[0] }));
  await writeFile(join(episodes, names[0] + '.json'), JSON.stringify(first));
  const [unrelated] = await records.save(second);
  const dependent = join(state, 'dependent.json');
  await writeFile(dependent, JSON.stringify({ name: 'dependent', queued: true, resume: 'SAMPLE' }));
  await assert.rejects(records.removeRun('sample', jobs.removeModel), { statusCode: 409 });
  await access(join(episodes, names[0] + '.json'));
  await rm(dependent);
  assert.equal(await records.removeRun('sample', jobs.removeModel), true);
  await assert.rejects(access(data), { code: 'ENOENT' });
  await assert.rejects(access(log), { code: 'ENOENT' });
  await assert.rejects(access(join(state, 'sample.json')), { code: 'ENOENT' });
  assert.equal((await records.list('sample', 0)).total, 0);
  assert.equal((await records.record(unrelated)).durationMs, 112);
  assert.deepEqual(jobs.list(), []);
  assert.equal(await records.removeRun('sample', jobs.removeModel), false);
  await writeFile(join(state, 'old-deletion.json'), JSON.stringify({ name: 'old-deletion', steps: 64 }));
  await writeFile(join(state, 'old-deletion.log'), '{"event":"complete","steps":64}\n');
  assert.equal(await records.removeRun('old-deletion', jobs.removeModel), true);
  await assert.rejects(access(join(state, 'old-deletion.log')), { code: 'ENOENT' });
  assert.deepEqual(trainingJobs(process.cwd(), process.execPath, state, runs).list(), []);
  assert.throws(() => jobs.start({ policyMode: 'speed', steps: 256, seed: 7, learningRate: 0.0003 }), TypeError);
  console.log('Race IDs, import deduplication, model cascade deletion, and persistent replay retention passed.');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
