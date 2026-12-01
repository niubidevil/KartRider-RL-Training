import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
const records = raceRecords(runs, uploads, join(scratch, 'reference.json'));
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

  const jobs = trainingJobs(process.cwd(), process.execPath, state, runs);
  await writeFile(join(data, 'policy.json'), '{}');
  await writeFile(join(data, 'checkpoint.zip'), 'test');
  await writeFile(join(state, 'sample.json'), JSON.stringify({ name: 'sample', queued: true }));
  assert.throws(() => jobs.removeModel('sample'), { statusCode: 409 });
  await writeFile(join(state, 'sample.json'), JSON.stringify({ name: 'sample' }));
  const dependent = join(state, 'dependent.json');
  await writeFile(dependent, JSON.stringify({ name: 'dependent', queued: true, resume: 'SAMPLE' }));
  assert.throws(() => jobs.removeModel('sample'), { statusCode: 409 });
  await rm(dependent);
  assert.equal(jobs.removeModel('sample'), true);
  await access(join(data, 'evaluation.json'));
  await assert.rejects(access(join(data, 'checkpoint.zip')), { code: 'ENOENT' });
  assert.throws(() => jobs.start({ policyMode: 'speed', steps: 256, seed: 7, learningRate: 0.0003 }), TypeError);
  console.log('Modern and legacy race IDs, fastest replacement, import deduplication, and independent model deletion passed.');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
