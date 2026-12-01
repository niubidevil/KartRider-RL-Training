import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const area = await mkdtemp(join('.runtime', 'race-budget-'));
const port = Number(process.env.PPKDC_RACE_BUDGET_TEST_PORT ?? 8958);
const origin = 'http://127.0.0.1:' + port;
const runs = resolve(area, 'runs');
const state = resolve(area, 'jobs');
const server = spawn(process.execPath, ['web-sim/server.mjs'], { env: { ...process.env, PPKDC_PORT: String(port),
  PPKDC_RUNS_DIR: runs, PPKDC_STATE_DIR: state, PPKDC_TUNING_DIR: resolve(area, 'tuning'), PPKDC_ENABLE_LAN_WORKERS: '0' },
windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
const settings = { nSteps: 64, batchSize: 32, nEpochs: 1, fullTicks: 16, timeoutSeconds: 16, stallSeconds: 1, stallDistance: 50 };
const params = { seed: 17, learningRate: 0.0003, settings };

async function api(path, data, expected = 200) {
  const response = await fetch(origin + path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin }, body: JSON.stringify(data),
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

async function waitFor(name, predicate) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const job = (await api('/api/status')).jobs.find(job => job.name === name);
    if (job?.status === 'failed') assert.fail(job.error);
    if (job && predicate(job)) return job;
    await setTimeout(120);
  }
  assert.fail('Job did not reach the requested state: ' + name);
}

async function transfer(name) {
  const pack = await fetch(origin + '/api/models/' + name);
  assert.equal(pack.status, 200);
  const sent = await fetch(origin + '/api/models', { method: 'POST',
    headers: { 'Content-Type': 'application/zip', origin }, body: await pack.arrayBuffer() });
  assert.equal(sent.status, 201, sent.ok ? '' : await sent.text());
  return sent.json();
}

async function updatesFrom(name) {
  return (await readFile(join(state, name + '.log'), 'utf8')).split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }).filter(event => event.event === 'update');
}

function workerStopped(job) {
  if (!job.pid) return true;
  try { process.kill(job.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

async function continueCompleted(name) {
  const playwright = process.env.PPKDC_PLAYWRIGHT_ROOT;
  if (!playwright) return api('/api/training/' + name + '/resume', { appendRaces: 1 }, 202);
  const { chromium } = createRequire(import.meta.url)(playwright);
  const browser = await chromium.launch({ executablePath: process.env.PPKDC_BROWSER ??
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  try {
    const page = await browser.newPage();
    await page.goto(origin + '/web/#training-history');
    await page.locator('#task-list').selectOption(name);
    await page.waitForFunction(() => document.querySelector('#append-races').value === '1' &&
      !document.querySelector('#continue').disabled);
    const ready = page.waitForResponse(origin + '/api/training/' + name + '/resume');
    await page.getByRole('button', { name: '继续原任务' }).click();
    const response = await ready;
    assert.equal(response.status(), 202, await response.text());
  } finally { await browser.close(); }
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server did not start.'))]);
  const { name } = await api('/api/training', { ...params, targetRaces: 10, settings: { ...settings, batchSize: 128,
    groupStepBudget: 64 }, customParameters: {
    format: 'ppkdc-training-parameters-v1', parameters: { crashPenalty: { min: 0, max: 10, value: 4 },
      batchSize: { min: 16, max: 64, value: 32 } },
  } }, 202);
  const result = await waitFor(name, job => job.status === 'complete' && workerStopped(job));
  assert.equal(result.stopReason, 'target');
  assert.equal(result.autoRaceBudget, true);
  assert.equal(result.settings.crashPenalty, 4);
  assert.equal(result.completedRaces, 10);
  assert.equal(result.sealedRaces, 10);
  const list = await api('/api/records?run=' + name);
  assert.equal(list.rows.filter(row => row.stage === 'training').length, result.completedRaces);
  assert.equal(list.total, 10);
  assert.equal(Math.max(...list.rows.map(row => row.steps)), result.sealedSteps);
  const failed = result.episodes.filter(row => row.outcome !== 'finished');
  assert.ok(failed.length > 0 && failed.every(row => Number.isFinite(row.distance)));
  assert.equal(result.replays.farthest.distance, Math.max(...failed.map(row => row.distance)));
  assert.ok(list.rows.some(row => row.id === result.replays.farthest.id));
  assert.match(result.replays.latest.id, /train-/);
  const manualUpdates = await updatesFrom(name);
  assert.equal(manualUpdates.length, 1);
  assert.equal(manualUpdates[0].samples, result.progress);
  assert.ok(result.progress < settings.nSteps);
  assert.equal(manualUpdates[0].optimizerEpochs, settings.nEpochs);
  console.log('Exact target 10 used', result.progress, 'real samples in its short PPO batch.');
  const manual = await transfer(name);
  assert.equal(manual.completedRaces, 10);
  await continueCompleted(name);
  const direct = await waitFor(name, job => job.status === 'complete' && job.completedRaces === 11 && workerStopped(job));
  assert.equal(direct.sealedRaces, 11);
  assert.equal((await api('/api/records?run=' + name)).total, 11);
  await api('/api/training/' + manual.name + '/resume', { appendRaces: 1 }, 202);
  const extended = await waitFor(manual.name, job => job.status === 'complete');
  assert.equal(extended.targetRaces, 11);
  assert.equal(extended.completedRaces, 11);
  assert.equal((await api('/api/records?run=' + manual.name)).total, 1);
  console.log('Both direct and portable continuation stopped at 11 races.');

  await waitFor(manual.name, workerStopped);
  const capped = (await api('/api/training', { ...params, steps: 64, targetRaces: 30 }, 202)).name;
  const atCap = await waitFor(capped, job => job.status === 'paused');
  assert.equal(atCap.stopReason, 'step-budget');
  assert.equal(atCap.progress, 64);
  assert.ok(atCap.completedRaces < 30);
  await api('/api/training/' + capped + '/resume', {}, 400);
  await api('/api/training/' + capped + '/resume', { appendSteps: 128 }, 202);
  const finished = await waitFor(capped, job => job.status === 'complete' && workerStopped(job));
  assert.equal(finished.completedRaces, 30);

  const fixed = (await api('/api/training', { ...params, checkpointRaces: 3 }, 202)).name;
  await waitFor(fixed, job => job.status === 'running' && job.sealedRaces >= 3);
  const log = await updatesFrom(fixed);
  for (const [index, update] of log.entries()) {
    assert.equal(update.sealed, Math.floor(update.completedRaces / 3) > Math.floor((log[index - 1]?.completedRaces ?? 0) / 3));
  }
  await api('/api/training/' + fixed + '/pause', {}, 202);
  const paused = await waitFor(fixed, job => job.status === 'paused');
  assert.equal(paused.completedRaces, paused.sealedRaces);
  const restored = await transfer(fixed);
  assert.equal(restored.checkpointRaces, 3);
  assert.equal(restored.completedRaces, paused.completedRaces);
  await api('/api/training/' + restored.name + '/resume', {}, 202);
  await waitFor(restored.name, job => job.completedRaces > paused.completedRaces);
  await api('/api/training/' + restored.name + '/pause', {}, 202);
  const continued = await waitFor(restored.name, job => job.status === 'paused');
  assert.ok(continued.sealedRaces > paused.sealedRaces);
  console.log('Automatic archive resumed from', paused.sealedRaces, 'races to', continued.sealedRaces, 'races.');

  const automatic = (await api('/api/training', { ...params, cores: 2, automatic: true, targetRaces: 10, customParameters: {
    format: 'ppkdc-training-parameters-v1', parameters: { crashPenalty: { min: 0, max: 10, value: 4 },
      batchSize: { min: 16, max: 64, value: 32 } },
  } }, 202)).name;
  await waitFor(automatic, job => job.status === 'running' && job.completedSegments >= 2);
  await api('/api/training/' + automatic + '/pause', {}, 202);
  const autoPaused = await waitFor(automatic, job => job.status === 'paused');
  assert.equal(autoPaused.settings.crashPenalty, result.settings.crashPenalty);
  assert.equal(autoPaused.completedRaces, autoPaused.sealedRaces);
  assert.equal(autoPaused.segmentProgress, autoPaused.completedRaces % autoPaused.targetRaces);
  const autoUpdates = await updatesFrom(automatic);
  const boundaries = autoUpdates.filter((row, i) => row.completedSegments > (autoUpdates[i - 1]?.completedSegments ?? 0));
  assert.ok(boundaries.length >= 2);
  for (const boundary of boundaries) {
    assert.equal(boundary.completedRaces, boundary.completedSegments * 10);
    assert.equal(boundary.segmentProgress, 0);
    assert.equal(boundary.sealed, true);
    assert.equal(boundary.optimizerEpochs, settings.nEpochs);
    assert.ok(boundary.samples > 0 && boundary.samples < settings.nSteps);
  }
  assert.equal(boundaries[0].samples, manualUpdates[0].samples);
  const automaticRecords = await api('/api/records?run=' + automatic);
  assert.equal(automaticRecords.total, autoPaused.completedRaces);
  await api('/api/training/' + automatic + '/resume', { appendRaces: 1 }, 400);
  await api('/api/training/' + automatic + '/resume', { learningRate: 0.001 }, 400);
  const autoImported = await transfer(automatic);
  assert.equal(autoImported.automatic, true);
  assert.equal(autoImported.targetRaces, 10);
  assert.equal(autoImported.completedSegments, autoPaused.completedSegments);
  assert.equal(autoImported.segmentProgress, autoPaused.segmentProgress);
  assert.equal((await waitFor(autoImported.name, job => job.status === 'paused')).cores, 2);
  await api('/api/training/' + autoImported.name + '/resume', {}, 202);
  await waitFor(autoImported.name, job => job.status === 'running' && job.completedSegments > autoPaused.completedSegments);
  await api('/api/training/' + autoImported.name + '/pause', {}, 202);
  const autoContinued = await waitFor(autoImported.name, job => job.status === 'paused');
  assert.ok(autoContinued.completedRaces >= (autoPaused.completedSegments + 1) * 10);
  console.log('Shared custom settings used exact 10-race segments, including after export and import.');

  const group = (await api('/api/training', { ...params, automatic: true, steps: 64, seeds: [17, 29] }, 202)).name;
  const secondSeed = group + '-s2';
  await waitFor(secondSeed, job => job.completedSegments >= 1);
  await waitFor(group, job => job.completedSegments >= 2);
  const second = await waitFor(secondSeed, job => ['running', 'evaluating'].includes(job.status));
  assert.equal(second.seed, 29);
  await api('/api/training/' + secondSeed + '/pause', {}, 202);
  const groupPaused = await waitFor(secondSeed, job => job.status === 'paused');
  const first = await waitFor(group, job => job.status === 'queued');
  assert.equal(first.seed, 17);
  assert.ok(groupPaused.completedSegments >= 1);
  const firstUpdates = await updatesFrom(group);
  assert.ok(firstUpdates.length >= 2);
  for (const update of firstUpdates) {
    assert.equal(update.steps, update.completedSegments * 64);
    assert.equal(update.sealed, true);
  }
  assert.ok((await api('/api/records?run=' + group)).rows.some(row => row.stage === 'evaluation'));
  const onePass = (await api('/api/training', { ...params, steps: 64, seeds: [17, 29] }, 202)).name;
  const onePassFirst = await waitFor(onePass, job => job.status === 'complete');
  const onePassSecond = await waitFor(onePass + '-s2', job => job.status === 'complete');
  assert.equal(onePassFirst.progress, 64);
  assert.equal(onePassSecond.progress, 64);
  assert.equal((await waitFor(secondSeed, job => job.status === 'paused')).sealedSteps, groupPaused.sealedSteps);
  console.log('Two seeds rotated through 64-step segments with independent checkpoints and evaluations.');
} finally {
  if (server.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
  const names = await readdir(runs).catch(() => []);
  await Promise.all(names.map(name => writeFile(join(runs, name, 'pause.request'), '').catch(() => {})));
}
