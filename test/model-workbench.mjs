import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pinnedGameRevision, keyRecording } from '../web-sim/recording-format.mjs';
import { archivedSettings } from '../web-sim/training-settings.mjs';

const area = await mkdtemp(resolve('.runtime', 'model-workbench-'));
const runs = join(area, 'runs');
const state = join(area, 'jobs');
const port = process.env.PPKDC_MODEL_TEST_PORT ?? '8968';
const origin = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: port, PPKDC_GAME_REVISION: pinnedGameRevision,
    PPKDC_STATE_DIR: state, PPKDC_RUNS_DIR: runs, PPKDC_ENABLE_LAN_WORKERS: '0' },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
let browser;

async function api(path, data, expected = 200) {
  const response = await fetch(origin + path, data === undefined ? {} : {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const content = await response.json();
  assert.equal(response.status, expected, JSON.stringify(content));
  return content;
}

async function completed(run) {
  const end = Date.now() + 300_000;
  while (Date.now() < end) {
    const { jobs } = await api('/api/status');
    const job = jobs.find(item => item.name === run);
    assert.notEqual(job?.status, 'failed', job?.error);
    if (job?.status === 'complete' && !job.pid) return job;
    if (job?.status === 'complete') {
      try { process.kill(job.pid, 0); } catch (error) { if (error.code === 'ESRCH') return job; }
    }
    await setTimeout(200);
  }
  assert.fail('Training did not finish: ' + run);
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  const parameters = { targetRaces: 1, seed: 17, learningRate: 0.0003, policyMode: 'full',
    settings: { nSteps: 64, batchSize: 32, nEpochs: 1, fullTicks: 16, timeoutSeconds: 16, stallSeconds: 1, stallDistance: 50 } };
  const drivingKeys = ['startBoost', 'nitroInventory', 'instant', 'extendedObservation', 'multiHeadActions'];
  const oldDriving = Object.fromEntries(drivingKeys.map(key => [key, false]));
  for (const key of drivingKeys) assert.equal(archivedSettings({})[key], false);
  const first = await api('/api/training', { ...parameters, modelLabel: '验收模型',
    settings: { ...parameters.settings, ...oldDriving } }, 202);
  const firstJob = await completed(first.name);
  const second = await api('/api/training', { ...parameters, modelId: first.modelId }, 202);
  const secondJob = await completed(second.name);
  assert.equal(first.modelId, second.modelId);
  assert.equal(secondJob.resume, first.name);
  for (const key of drivingKeys) assert.equal(secondJob.settings[key], false, 'inherited ' + key);
  assert.equal(secondJob.sealedSteps > firstJob.sealedSteps, true);
  await api('/api/training/' + second.name + '/resume', { appendRaces: 1 }, 202);
  const appended = await completed(second.name);
  assert.equal(appended.sealedRaces, 2);

  const before = await api('/api/models/' + first.modelId + '/history');
  assert.equal(before.history.length, 3);
  assert.deepEqual(before.history.map(entry => entry.races), [1, 1, 1]);
  assert.ok(before.history.every(entry => entry.evaluationCount === 1 && entry.checkpoints.length === 1 && entry.steps > 0));
  assert.equal(before.history[1].source.run, first.name);

  // Known result summaries exercise sorting and eviction independently of short-run PPO quality.
  const publication = JSON.parse(await readFile(join(runs, second.name, 'publication.json'), 'utf8'));
  const [steps, token] = publication.latest.split('-');
  const output = join(runs, second.name, 'generations', publication.latest, 'records');
  const config = { track: secondJob.track, kart: secondJob.kart, gameRevision: pinnedGameRevision,
    engineGrade: 5, raceMode: 'time-attack', laps: 2 };
  for (const n of [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]) {
    const name = `eval-${steps}-${String(n).padStart(3, '0')}-${token}.json`;
    const data = { ...keyRecording(config, [], 'finished', 32000 + n * 16), stage: 'evaluation',
      steps: Number(steps), completedLaps: 2, scenario: 'standard-v1' };
    await writeFile(join(output, name), JSON.stringify(data));
  }
  const scores = await api('/api/records?model=' + first.modelId);
  assert.equal(scores.total, 10);
  assert.deepEqual(scores.rows.map(row => row.durationMs), Array.from({ length: 10 }, (_, id) => 32016 + id * 16));
  const history = await api('/api/models/' + first.modelId + '/history');
  assert.equal(history.history[0].records.length, 10);
  assert.equal(history.history[1].records.length, 0);
  const end = Date.now() + 12_000;
  while ((await readdir(output)).length !== 10 && Date.now() < end) await setTimeout(200);
  assert.equal((await readdir(output)).length, 10);

  if (process.env.PPKDC_PLAYWRIGHT_ROOT) {
    const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
    browser = await chromium.launch({ executablePath: process.env.PPKDC_BROWSER ??
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', args: ['--disable-background-networking'] });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/web/#training-manual');
    await page.locator('#training-model option').filter({ hasText: '验收模型' }).waitFor({ state: 'attached' });
    await page.locator('#model-picker').click();
    await page.locator('#selection-gallery').getByRole('button', { name: '选择 验收模型', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#training-model-title').textContent === '验收模型');
    for (const key of drivingKeys) assert.equal(await page.locator('#training [name="' + key + '"]').isChecked(), false);
    await page.locator('#parameter-mode').selectOption('pro');
    const protocolSwitch = page.locator('#training [name=startBoost]');
    await protocolSwitch.check();
    await page.locator('#launch-hint').filter({ hasText: '沿用封存的驾驶协议' }).waitFor();
    assert.ok(await page.locator('#training [type=submit]').isDisabled());
    await protocolSwitch.uncheck();
    await page.locator('#training [type=submit]:enabled').waitFor();
    await page.locator('#model-picker').click();
    await page.locator('#selection-gallery').getByRole('button', { name: '选择 新建模型', exact: true }).click();
    for (const key of drivingKeys) assert.equal(await page.locator('#training [name="' + key + '"]').isChecked(), true);
    assert.equal(await page.getByRole('link', { name: 'LLM 调参' }).count(), 0);
    await page.getByRole('link', { name: '历史任务' }).click();
    await page.locator('#job-count').filter({ hasText: /2 个任务/ }).waitFor();
    await page.locator('#history-filters > summary').click();
    await page.locator('#history-model').selectOption(first.modelId);
    await page.locator('#data-track').selectOption(config.track);
    await page.locator('#data-kart').selectOption(String(config.kart));
    assert.equal(await page.locator('#history-list tbody tr').count(), 2);
    await page.getByRole('link', { name: '模型与成绩', exact: true }).click();
    await page.locator('#archive-records li').first().getByRole('button', { name: '来源训练' }).click();
    const modal = page.getByRole('dialog', { name: '训练历史' });
    await modal.getByRole('button', { name: '播放第 1 名 · 0:32.016' }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await modal.isVisible(), false);
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const route of ['training-manual', 'training-fixed', 'training-history', 'data']) {
        await page.evaluate(value => { location.hash = value; }, route);
        await page.waitForFunction(value => document.documentElement.dataset.page === value, route);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `${route} at ${width}`);
      }
    }
    assert.deepEqual(errors, []);
  }
  await api('/api/models/remove', { id: first.modelId }, 200);
  assert.equal((await api('/api/status')).models.some(model => model.id === first.modelId), false);
  assert.equal((await api('/api/records?model=' + first.modelId)).total, 0);
  console.log('Model continuation, append history, top ten, browser filters and model removal passed.');
} finally {
  await browser?.close();
  const exited = once(server, 'exit');
  if (server.exitCode === null && !server.signalCode) { server.kill(); await exited; }
}
