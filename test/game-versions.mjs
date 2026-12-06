import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pinnedGameRevision } from '../web-sim/recording-format.mjs';
import { defaultGameRevision } from '../web-sim/game-version.mjs';

const old = process.env.PPKDC_TEST_OLD_REVISION ?? pinnedGameRevision;
const area = await mkdtemp(join('.runtime', 'version-check-'));
const port = process.env.PPKDC_VERSION_TEST_PORT ?? '8915';
const origin = 'http://127.0.0.1:' + port;
const env = { ...process.env, PPKDC_PORT: port, PPKDC_STATE_DIR: resolve(area, 'jobs'),
  PPKDC_RUNS_DIR: resolve(area, 'runs'), PPKDC_GAME_VERSION_FILE: resolve(area, 'game-version.json') };
delete env.PPKDC_GAME_REVISION;
let server;
let name;

async function api(path, value, status = 200, revision) {
  const headers = revision ? { 'x-ppkdc-game-revision': revision } : {};
  const options = value === undefined ? { headers } : { method: 'POST', headers: { ...headers, origin,
    'content-type': 'application/json' }, body: JSON.stringify(value) };
  const response = await fetch(origin + path, options);
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

async function until(check) {
  const deadline = Date.now() + 85_000;
  do {
    const result = await check();
    if (result) return result;
    await setTimeout(250);
  } while (Date.now() < deadline);
  assert.fail('Version test did not reach requested state.');
}

async function start(revision) {
  server = spawn(process.execPath, ['web-sim/server.mjs'], { env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  const versions = await until(() => {
    assert.equal(server.exitCode, null, 'KartSim failed to start');
    return api('/api/game-versions').catch(() => null);
  });
  assert.equal(versions.active, revision);
  const page = await fetch(origin + '/web/').then(response => response.text());
  assert.ok(page.includes('content="' + revision + '"'));
  return versions;
}

async function stop() {
  if (server && server.exitCode === null && !server.signalCode) {
    const closing = once(server, 'exit');
    server.kill();
    await closing;
  }
}

async function current(status, steps = 0) {
  const job = (await api('/api/status')).jobs.find(row => row.name === name);
  if (job?.status === 'failed') assert.fail(job.error);
  return job?.status === status && job.sealedSteps >= steps && job;
}

try {
  const versions = await start(defaultGameRevision);
  assert.ok(versions.versions.some(row => row.revision === old && row.installed && row.compatible));
  await api('/api/game-versions/select', { revision: '0'.repeat(40) }, 400);
  assert.equal((await api('/api/game-versions/select', { revision: old })).active, defaultGameRevision);
  await stop();
  await start(old);
  assert.match((await api('/api/catalog', undefined, 409, defaultGameRevision)).error, /刷新/);
  const catalog = await api('/api/catalog');
  const track = catalog.tracks.find(row => row.id === 'village_F01');
  const kart = catalog.vehicles.find(row => row.id === 373);
  assert.equal(track.laps, 1);
  const identity = { track: track.id, kart: kart.id, laps: track.laps, raceMode: track.raceMode,
    gameRevision: old, trackHash: track.contentHash, kartHash: kart.contentHash };
  name = (await api('/api/training', { ...identity, steps: 64, fixedInterval: 128, seed: 17, cores: 1,
    learningRate: 0.0003, settings: { nSteps: 64, batchSize: 32, nEpochs: 1, stallSeconds: 1, timeoutSeconds: 16 } }, 202)).name;
  await until(() => current('running', 128));
  await api('/api/training/' + name + '/pause', {}, 202);
  const paused = await until(() => current('paused', 128));
  await api('/api/game-versions/select', { revision: defaultGameRevision });
  await stop();
  await start(defaultGameRevision);
  await api('/api/training/' + name + '/resume', {}, 409);
  await api('/api/game-versions/select', { revision: old });
  await stop();
  await start(old);
  await api('/api/training/' + name + '/resume', {}, 202);
  await until(() => current('running', paused.sealedSteps + 1));
  await api('/api/training/' + name + '/pause', {}, 202);
  const resumed = await until(() => current('paused', paused.sealedSteps + 1));
  name = undefined;
  console.log(JSON.stringify({ defaultGameRevision, historicalGameRevision: old,
    beforeResume: paused.sealedSteps, afterResume: resumed.sealedSteps }));
} finally {
  if (name) await writeFile(join(area, 'runs', name, 'pause.request'), '').catch(() => {});
  await stop();
}
