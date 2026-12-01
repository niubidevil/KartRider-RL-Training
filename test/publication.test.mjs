import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { publishedFile } from '../web-sim/publication.mjs';
import { raceRecords } from '../web-sim/race-records.mjs';
import { keyRecording } from '../web-sim/recording-format.mjs';

test('web and replay paths open only indexed generations', async () => {
  const runs = await mkdtemp(join('.runtime', 'publication-visibility-'));
  const run = join(runs, 'test');
  const records = raceRecords(runs, join(runs, '_imported-records'));
  const generation = step => `${String(step).padStart(12, '0')}-aaaaaaaa`;
  const recordName = step => `eval-${String(step).padStart(12, '0')}-001-aaaaaaaa`;
  const ids = step => 'local~test~' + recordName(step);
  try {
    for (const step of [64, 128]) {
      const dir = join(run, 'generations', generation(step));
      await mkdir(join(dir, 'records'), { recursive: true });
      await writeFile(join(dir, 'policy.json'), JSON.stringify({ steps: step }));
      await writeFile(join(dir, 'records', recordName(step) + '.json'), JSON.stringify(keyRecording(
        { track: 'village_R01', kart: 373, engineGrade: 5 }, [[0, 2, 1]], 'finished', 16)));
    }
    const setIndex = (steps, all) => writeFile(join(run, 'publication.json'),
      JSON.stringify({ version: 1, latest: generation(steps), generations: all.map(generation) }));
    await setIndex(64, [64]);
    assert.equal(JSON.parse(await readFile(publishedFile(run, 'policy.json'))).steps, 64);
    assert.equal(await records.record(ids(128)), null);
    assert.deepEqual((await records.list('test', 0)).rows.map(row => row.id), [ids(64)]);
    await setIndex(128, [64, 128]);
    assert.equal(JSON.parse(await readFile(publishedFile(run, 'policy.json'))).steps, 128);
    assert.equal(JSON.parse(await readFile(publishedFile(run, 'policy.json', undefined, generation(64)))).steps, 64);
    assert.ok(await records.record(ids(128)));
    assert.ok(await records.record(ids(64)));
    assert.equal((await records.list('test', 0)).total, 2);
    const staged = 'train-000000000132-aaaaaaaa';
    await mkdir(join(run, 'records'));
    await writeFile(join(run, 'records', staged + '.json'), JSON.stringify(keyRecording(
      { track: 'village_R01', kart: 373, engineGrade: 5 }, [[0, 2, 1]], 'timeout', 16)));
    await writeFile(join(run, 'batch-committed.json'), JSON.stringify({ steps: 128 }));
    assert.equal(await records.record('local~test~' + staged), null);
    await writeFile(join(run, 'batch-committed.json'), JSON.stringify({ steps: 132 }));
    assert.ok(await records.record('local~test~' + staged));
  } finally {
    await rm(runs, { recursive: true, force: true });
  }
});
