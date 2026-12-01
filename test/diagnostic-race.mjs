import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { publishedFile, publishedState } from '../web-sim/publication.mjs';
import { keyRecording } from '../web-sim/recording-format.mjs';

const area = resolve(await mkdtemp(join('.runtime', 'diagnostic-race-')));
const runs = join(area, 'runs');
const jobs = join(area, 'jobs');
const run = 'diagnostic-test';
const folder = join(runs, run);
await mkdir(runs);
await mkdir(jobs);
await cp(resolve(process.argv[2]), folder, { recursive: true });
const index = publishedState(folder);
const metadata = JSON.parse(await readFile(publishedFile(folder, 'policy.json'), 'utf8'));
const recorded = 'train-000000000040-aaaaaaaa';
const id = `local~${run}~${recorded}`;
await writeFile(join(folder, 'records', recorded + '.json'), JSON.stringify({
  ...keyRecording({ ...metadata, engineGrade: 5 }, [[0, 2, 1]], 'stalled', 64), stage: 'training',
}));
await writeFile(join(jobs, run + '.json'), JSON.stringify({ name: run, track: metadata.track,
  kart: metadata.kart, steps: 64, policyMode: 'full' }));
await writeFile(join(jobs, run + '.log'), [
  { event: 'episode', steps: 40, timeMs: 64, outcome: 'stalled', lap: 1, section: 7, distance: 123, raceRecord: recorded },
  { event: 'complete', steps: 64 },
].map(event => JSON.stringify(event)).join('\n'));
const port = process.env.PPKDC_DIAGNOSTIC_PORT ?? '8926';
const origin = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: port, PPKDC_RUNS_DIR: runs, PPKDC_STATE_DIR: jobs, PPKDC_TUNING_DIR: join(area, 'tuning') },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});

async function api(path, payload, status = 200) {
  const request = payload === undefined ? {} : {
    method: 'POST', body: JSON.stringify(payload), headers: { 'content-type': 'application/json', origin },
  };
  const response = await fetch(origin + path, request);
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  const status = () => api('/api/status');
  const before = (await status()).jobs[0].replays;
  assert.equal(before.latest.id, id);
  assert.equal(before.farthest.available, true);
  assert.equal(before.bottleneck.section, 7);
  await api('/api/records/remove', { id });
  const after = (await status()).jobs[0].replays;
  assert.equal(after.latest.id, id);
  assert.equal(after.latest.available, false);
  await api('/api/records/' + id, undefined, 404);
  const repeated = await api('/api/records/retest', { run }, 201);
  const diagnostic = await api('/api/records/' + repeated.id);
  assert.notEqual(repeated.id, id);
  assert.equal(diagnostic.stage, 'diagnostic');
  assert.equal(diagnostic.scenario, 'standard-v1');
  assert.equal(diagnostic.diagnostic.generation, index.latest);
  const modelHash = createHash('sha256').update(await readFile(publishedFile(folder, 'policy.zip'))).digest('hex');
  assert.equal(diagnostic.diagnostic.modelSha256, modelHash);
  assert.match(diagnostic.raceProtocol.id, /^race:v1:/);
  console.log(repeated.id, repeated.outcome, diagnostic.diagnostic.modelSha256);
} finally {
  const exited = once(server, 'exit');
  if (server.exitCode === null && !server.signalCode) {
    server.kill();
    await exited;
  }
}
