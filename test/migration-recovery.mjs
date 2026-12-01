import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pinnedGameRevision } from '../web-sim/recording-format.mjs';

const root = resolve('.');
const area = await mkdtemp(join(root, '.runtime', 'migrate-'));
const source = join(area, 'source');
const python = join(root, '.runtime', 'python', 'Scripts', 'python.exe');
const port = process.env.PPKDC_MIGRATION_TEST_PORT ?? '8937';
const origin = 'http://127.0.0.1:' + port;
const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
const revision = '.runtime/game-version.json';
const hold = '.runtime/migration-hold';
let name;
let server;
let browser;

async function api(path, body, status = 200) {
  const headers = { origin };
  if (body !== undefined) headers['content-type'] = Buffer.isBuffer(body) ? 'application/zip' : 'application/json';
  const response = await fetch(origin + path, { headers, signal: AbortSignal.timeout(180_000),
    method: body === undefined ? 'GET' : 'POST', body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}

async function until(check) {
  const end = Date.now() + 150_000;
  do {
    const result = await check();
    if (result) return result;
    await setTimeout(200);
  } while (Date.now() < end);
  assert.fail('Migration trial did not reach the expected state. Evidence: ' + area);
}

async function runtime(directory) {
  await mkdir(join(directory, '.runtime', 'KartSim-main'), { recursive: true });
  for (const relative of ['.runtime/KartSim-main/client', '.runtime/KartSim-main/mirror', 'web-sim/node_modules']) {
    await symlink(join(root, relative), join(directory, relative), 'junction');
  }
}

async function start(cwd) {
  const env = { ...process.env, PPKDC_PORT: port, PPKDC_PYTHON: python, PPKDC_GAME_VERSION_FILE: join(cwd, revision) };
  for (const key of ['PPKDC_GAME_REVISION', 'PPKDC_GAME_ROOT', 'PPKDC_GAME_PROBE_ROOT', 'PPKDC_RESOURCE_REGISTRY',
    'PPKDC_RUNS_DIR', 'PPKDC_STATE_DIR', 'PPKDC_TUNING_DIR', 'PPKDC_ENABLE_LAN_WORKERS']) delete env[key];
  server = spawn(process.execPath, ['web-sim/server.mjs'], { cwd, env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  return until(() => api('/api/status').catch(() => null));
}

async function stop() {
  if (server?.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
}

async function task(id = name) {
  const result = (await api('/api/status')).jobs.find(job => job.name === id);
  assert.notEqual(result?.status, 'failed', result?.error);
  return result;
}

try {
  for (const folder of ['tools', 'training', 'web', 'web-sim']) {
    await cp(join(root, folder), join(source, folder), { recursive: true,
      filter: path => !['node_modules', '__pycache__'].includes(basename(path)) });
  }
  await runtime(source);
  await writeFile(join(source, revision), JSON.stringify({ revision: pinnedGameRevision }));
  await start(source);
  const { name: archived } = await api('/api/training', { steps: 64, seed: 17, learningRate: 0.0003, cores: 1, track: 'village_F01', kart: 373,
    settings: { nSteps: 64, batchSize: 32, nEpochs: 1, stallSeconds: 5, timeoutSeconds: 60, environments: 1 } }, 202);
  await until(async () => (await task(archived))?.status === 'complete');
  const prior = (await api('/api/records?run=' + archived)).rows.find(row => row.stage === 'baseline' && row.outcome === 'finished');
  assert.ok(prior);
  const recording = await api('/api/records/' + prior.id);
  ({ name } = await api('/api/training', { steps: 512, seed: 23, learningRate: 0.0003, cores: 1, track: 'village_F01', kart: 373,
    course: 'formal', qualification: true,
    settings: { nSteps: 64, environments: 4, batchSize: 32, nEpochs: 1, stallSeconds: 2, timeoutSeconds: 16 } }, 202));
  await until(async () => {
    if ((await task())?.status !== 'running') return false;
    const response = await fetch(origin + `/api/training/${name}/pause`, { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: '{}' });
    return response.status === 202;
  });
  const paused = await until(async () => {
    const job = await task();
    return job?.status === 'paused' && job;
  });
  assert.ok(paused.sealedSteps > 0 && paused.sealedSteps < 512);
  const sourceCheckpoint = await readFile(join(source, 'runs', name, 'checkpoint.zip'));
  const pkg = await api('/api/migration/export', {});
  assert.equal(pkg.format, 3);
  const data = Buffer.from(await fetch(origin + pkg.url).then(response => response.arrayBuffer()));
  assert.equal((await api('/api/migration/preview', data)).format, 3);
  const recovered = await api('/api/migration/restore', data);
  const target = recovered.target;
  assert.ok(resolve(target).startsWith(source + '\\'));
  assert.equal((await readFile(join(target, hold))).length, 0);
  assert.deepEqual(await readFile(join(target, 'runs', name, 'checkpoint.zip')), sourceCheckpoint);
  await stop();

  await runtime(target);
  assert.equal((await start(target)).migrationHeld, true);
  assert.match((await api(`/api/training/${name}/resume`, {}, 409)).error, /调度已暂停/);
  await writeFile(join(target, revision), JSON.stringify({ revision: '0'.repeat(40) }));
  assert.match((await api('/api/migration/activate', {}, 409)).error, /安装并启动/);
  assert.equal((await api('/api/status')).migrationHeld, true);
  await writeFile(join(target, revision), JSON.stringify({ revision: pinnedGameRevision }));
  await api('/api/migration/activate', {});
  assert.deepEqual(await api('/api/records/' + prior.id), recording);
  await api(`/api/training/${name}/resume`, {}, 202);
  const complete = await until(async () => {
    const job = await task();
    return job?.status === 'complete' && job;
  });
  assert.equal(complete.sealedSteps, 512);
  assert.deepEqual(await readFile(join(source, 'runs', name, 'checkpoint.zip')), sourceCheckpoint);

  const { rows } = await api('/api/records?run=' + name);
  assert.ok(rows.some(record => record.stage === 'evaluation'));
  assert.equal(recording.raceProtocol.definition.track, 'village_F01');
  const model = await fetch(origin + '/api/models/' + archived);
  assert.equal(model.status, 200, model.ok ? undefined : await model.text());
  assert.ok((await model.arrayBuffer()).byteLength > 1000);

  browser = await chromium.launch({ executablePath: process.env.PPKDC_BROWSER ??
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
  args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  await page.goto(origin + '/web/#live');
  await page.locator('#race-record').selectOption(prior.id);
  await page.locator('#play-3d').click();
  await page.waitForFunction(() => document.querySelector('#game-scene').dataset.result ||
    document.querySelector('#scene-playback-status').textContent.startsWith('无法播放'), {}, { timeout: 90_000 });
  const result = await page.locator('#game-scene').getAttribute('data-result');
  assert.ok(result, await page.locator('#scene-playback-status').textContent());
  assert.equal(JSON.parse(result).matches, true);
  const evidence = { exported: pkg.files, bytes: pkg.bytes, paused: paused.sealedSteps, resumed: complete.sealedSteps,
    record: prior.id, replay: JSON.parse(result), area };
  await writeFile(join(area, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await browser?.close();
  await stop();
}
