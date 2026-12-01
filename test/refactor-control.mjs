import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const area = await mkdtemp(join('.runtime', 'refactor-control-'));
const settings = { nSteps: 64, batchSize: 32, nEpochs: 1, stallSeconds: 1, timeoutSeconds: 16 };
const port = Number(process.env.PPKDC_TEST_PORT ?? 8897);
const origin = 'http://127.0.0.1:' + port;
const tuning = join(area, 'tuning');
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: String(port), PPKDC_STATE_DIR: resolve(area, 'jobs'),
    PPKDC_RUNS_DIR: resolve(area, 'runs'), PPKDC_TUNING_DIR: resolve(tuning) },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
let name;

async function api(path, value, expected = 200) {
  const response = await fetch(origin + path, value === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin }, body: JSON.stringify(value),
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

async function waitFor(predicate, limit = 120_000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const result = await predicate();
    if (result) return result;
    await setTimeout(180);
  }
  assert.fail('Control did not reach the requested state.');
}

async function job() {
  const result = (await api('/api/status')).jobs.find(job => job.name === name);
  if (result?.status === 'failed') assert.fail(result.error);
  return result;
}

async function browserPages() {
  const modulePath = process.env.PPKDC_PLAYWRIGHT_ROOT;
  if (!modulePath) return;
  const { chromium } = createRequire(import.meta.url)(modulePath);
  const browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking'],
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/web/');
    await page.waitForFunction(() => !document.querySelector('#kart-select').disabled);
    await page.waitForFunction(() => document.querySelector('#host-resources').textContent.includes('可用内存'));
    assert.equal(await page.locator('.monitor-panel').isVisible(), false);
    assert.equal(await page.locator('#current-stage').count(), 0);
    assert.equal(await page.getByRole('link', { name: '实机回放', exact: true }).first().isVisible(), true);
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const route of ['overview', 'training-manual', 'training-fixed', 'training-current', 'training-history', 'training-llm', 'data',
        'resources-client', 'resources-tracks', 'resources-vehicles', 'settings', 'live']) {
        await page.evaluate(hash => { location.hash = hash; }, route);
        await page.waitForFunction(expected => document.documentElement.dataset.page === expected, route);
        if (route.startsWith('resources-')) await page.locator('#resources-content form').waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2),
          'page overflow: ' + route + ' at ' + width);
        if (width === 1440 && !route.startsWith('training-')) {
          assert.ok(await page.locator('.layout').evaluate(layout => layout.getBoundingClientRect().left >= 40));
        }
      }
    }
    const maps = await api('/api/resources?type=tracks');
    assert.equal(new Set(maps.map(row => row.id.toLowerCase())).size, maps.length);
    assert.ok(maps.some(row => row.id === 'village_R01' && row.theme === 'village'));
    assert.ok(!maps.some(row => row.id === 'facelift_village_R01'));
    await page.goto(origin + '/web/#resources-tracks');
    await page.getByRole('heading', { name: '地图汇总' }).waitFor();
    await page.getByRole('button', { name: /^城镇 / }).click();
    await page.getByRole('heading', { name: '城镇', exact: true }).waitFor();
    await page.getByRole('searchbox', { name: '按名称或编号查找地图' }).fill('village_R01');
    const town = page.locator('[data-resource-id="village_R01"]');
    await town.locator('.resource-preview[data-loaded]').waitFor();
    await page.getByRole('combobox', { name: '按赛制筛选' }).selectOption('item');
    await page.getByText('没有符合条件的地图。', { exact: true }).waitFor();
    assert.ok(await page.locator('.resource-browser').evaluate(board => {
      const [left, right] = board.children;
      return left.getBoundingClientRect().right < right.getBoundingClientRect().left;
    }));
    await page.goto(origin + '/web/#resources-vehicles');
    await page.getByRole('heading', { name: '车型汇总' }).waitFor();
    await page.getByRole('button', { name: /^8代半 HT\+ / }).press('Enter');
    await page.getByRole('heading', { name: '8代半 HT+', exact: true }).waitFor();
    await page.getByRole('searchbox', { name: '按名称或编号查找车型' }).fill('正义');
    await page.locator('[data-resource-id="373"]').waitFor();
    await page.getByRole('link', { name: '实机回放', exact: true }).first().click();
    await page.getByRole('heading', { name: '实机回放', exact: true }).waitFor();
    await page.getByRole('link', { name: '训练', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#training [type=submit]').disabled);
    assert.equal(await page.locator('#race-target').isVisible(), true);
    assert.equal(await page.locator('#training [name=steps]').isVisible(), false);
    await page.locator('#budget-unit').selectOption('steps');
    assert.equal(await page.locator('#step-target').getAttribute('type'), 'range');
    assert.equal(await page.locator('#step-target').isVisible(), true);
    await page.locator('#track-photo-catalog').waitFor();
    assert.equal(await page.locator('#course-picker').evaluate(picker => picker.open), false);
    if (process.env.PPKDC_DESK_QA_DIR) {
      await page.locator('#desk-kart-photo').waitFor({ timeout: 15_000 }).catch(() => {});
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: join(process.env.PPKDC_DESK_QA_DIR, 'new-task-desktop.png') });
      await page.setViewportSize({ width: 390, height: 850 });
      await page.screenshot({ path: join(process.env.PPKDC_DESK_QA_DIR, 'new-task-mobile.png') });
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    const trackChoice = page.getByLabel('更换赛道', { exact: true });
    await trackChoice.focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#course-picker').evaluate(picker => picker.open), true);
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#course-picker').evaluate(picker => picker.open), false);
    assert.equal(await page.locator('#player-options').isVisible(), true);
    assert.equal(await page.locator('#training-settings').isVisible(), false);
    await page.locator('#player-options [name=crashPenalty]').fill('8');
    await page.locator('#parameter-mode').selectOption('pro');
    assert.equal(await page.locator('#training [name=crashPenalty]').inputValue(), '8');
    await page.locator('#training [name=crashPenalty]').evaluate(input => { input.value = '6'; });
    await page.locator('#parameter-mode').selectOption('simple');
    assert.equal(await page.locator('#player-options [name=crashPenalty]').inputValue(), '6');
    await page.locator('#parameter-mode').selectOption('custom');
    await page.getByLabel('添加参数').selectOption('crashPenalty');
    await page.getByLabel('最大值').fill('10');
    await page.getByRole('button', { name: '确认参数范围' }).click();
    assert.equal(await page.getByLabel('数值', { exact: true }).inputValue(), '6');
    const importFile = (min, max, value) => page.locator('#custom-parameter-file').setInputFiles({
      name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
        format: 'ppkdc-training-parameters-v1', parameters: { crashPenalty: { min, max, value } },
      })),
    });
    await importFile(0, 5, 9);
    await page.getByText('每次碰撞扣分的范围或数值无效。', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('数值', { exact: true }).inputValue(), '6');
    await importFile(0, 10, 4);
    await page.getByText('参数已导入，请确认数值。', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('数值', { exact: true }).inputValue(), '4');
    const launches = [];
    await page.route('**/api/training', route => {
      launches.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { name: 'ui-submission' } });
    });
    const form = page.locator('#training');
    const launch = async text => {
      const response = page.waitForResponse(origin + '/api/training');
      await form.getByRole('button', { name: text }).click();
      assert.equal((await response).status(), 202);
    };
    await page.locator('#budget-unit').selectOption('races');
    await page.locator('#race-target').fill('12');
    await form.locator('[name=resume]').evaluate(select => select.add(new Option('历史模型', 'ui-parent')));
    await form.locator('[name=resume]').selectOption('ui-parent');
    await form.locator('[name=qualification]').check();
    await launch('派发后台训练');
    await page.getByRole('link', { name: '固参自动', exact: true }).click();
    assert.equal(await page.locator('#race-target').inputValue(), '12');
    assert.equal(await page.locator('#parameter-mode').inputValue(), 'custom');
    assert.equal(await page.getByLabel('数值', { exact: true }).inputValue(), '4');
    assert.equal(await form.locator('[name=resume]').inputValue(), 'ui-parent');
    assert.ok(await form.locator('[name=qualification]').isChecked());
    await launch('开始持续训练');
    assert.equal(launches[0].targetRaces, 12);
    assert.equal(launches[0].resume, 'ui-parent');
    assert.equal(launches[0].qualification, true);
    assert.equal(launches[0].customParameters.parameters.crashPenalty.value, 4);
    assert.deepEqual(launches[1], { ...launches[0], automatic: true });

    await page.locator('#parameter-mode').selectOption('pro');
    await form.locator('[name=seeds]').fill('17, 29');
    await page.locator('#budget-unit').selectOption('steps');
    await page.locator('#step-target').fill('8192');
    await launch('开始持续训练');
    await page.getByRole('link', { name: '手动调参', exact: true }).click();
    assert.equal(await page.locator('#parameter-mode').inputValue(), 'pro');
    assert.equal(await page.locator('#step-target').inputValue(), '8192');
    assert.equal(await form.locator('[name=seeds]').inputValue(), '17, 29');
    await launch('派发后台训练');
    assert.equal(launches[3].steps, 8192);
    assert.deepEqual(launches[3].seeds, [17, 29]);
    assert.deepEqual(launches[2], { ...launches[3], automatic: true });
    assert.equal(await page.locator('#help-nSteps').count(), 1);

    const automatic = { name: 'ui-automatic', automatic: true, targetRaces: 10, status: 'evaluating', progress: 96,
      completedRaces: 14, sealedRaces: 10, steps: 256, completedSegments: 1, segmentProgress: 4,
      track: 'village_R01', kart: 373, seed: 17, cores: 1, policyMode: 'full', learningRate: 0.0003, episodes: [], recoverable: true };
    const history = { ...automatic, name: 'ui-history', status: 'complete', resume: 'ui-parent', automatic: false,
      episodes: [{ steps: 64, outcome: 'stalled', timeMs: 9900, distance: 147, crashes: 1 }],
      replays: { farthest: { id: 'local~ui-history~train-000000000064-aaaaaaaa', outcome: 'stalled', timeMs: 9900, distance: 147 } } };
    await page.route('**/api/status?*', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), jobs: [automatic, history] } });
    });
    let pauseRequest, resumeRequest;
    await page.route('**/api/training/ui-automatic/pause', route => {
      pauseRequest = route.request().postDataJSON();
      automatic.status = 'paused';
      return route.fulfill({ status: 202, json: {} });
    });
    await page.route('**/api/training/ui-automatic/resume', route => {
      resumeRequest = route.request().postDataJSON();
      automatic.status = 'queued';
      return route.fulfill({ status: 202, json: {} });
    });
    await page.getByRole('link', { name: /^当前任务/ }).click();
    const cards = page.locator('#current-job-cards');
    await cards.getByText('ui-automatic', { exact: true }).waitFor();
    if (process.env.PPKDC_DESK_QA_DIR) await page.screenshot({ path: join(process.env.PPKDC_DESK_QA_DIR, 'current-task-desktop.png') });
    assert.equal(await cards.getByText('ui-history', { exact: true }).count(), 0);
    await cards.getByRole('button', { name: '成绩分析' }).click();
    await page.getByRole('dialog', { name: '成绩分析' }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('dialog', { name: '成绩分析' }).isVisible(), false);
    await page.locator('#job-status').filter({ hasText: /已保存 1 段 · 当前段 4 \/ 10 局 · 累计 14 局/ }).waitFor();
    assert.equal(await page.locator('#progress').evaluate(meter => meter.value), 0.4);
    await page.locator('#pause').click();
    await page.locator('#job-status').filter({ hasText: /已暂停/ }).waitFor();
    assert.deepEqual(pauseRequest, {});
    for (const id of ['resume-rate', 'append-steps', 'append-races']) assert.ok(await page.locator('#' + id).isDisabled());
    await page.locator('#continue').click();
    await page.locator('#job-status').filter({ hasText: /待领取/ }).waitFor();
    assert.deepEqual(resumeRequest, {});
    await page.getByRole('link', { name: '历史任务', exact: true }).click();
    const taskTable = page.locator('#task-overview');
    await taskTable.getByText('ui-history', { exact: true }).waitFor();
    assert.equal(await taskTable.getByText('ui-automatic', { exact: true }).count(), 0);
    await taskTable.getByRole('button', { name: '成绩分析' }).click();
    const analysis = page.getByRole('dialog', { name: '成绩分析' });
    const farthest = analysis.getByRole('button', { name: '最远未完赛 · 147 米' });
    await farthest.waitFor();
    await analysis.getByText('任务继承链').click();
    assert.match(await analysis.locator('#analysis-lineage').textContent(), /ui-parent · 来源任务不在本机/);
    await page.route('**/api/records/local~ui-history~train-000000000064-aaaaaaaa', route => route.fulfill({ status: 200, json: {} }));
    await farthest.click();
    await page.waitForFunction(() => location.hash === '#live');
    await page.getByRole('link', { name: '训练', exact: true }).click();
    await page.getByRole('link', { name: 'LLM 调参', exact: true }).click();
    assert.equal(await page.getByText('该功能尚未开发完毕', { exact: true }).isVisible(), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function browserModel(run) {
  const modulePath = process.env.PPKDC_PLAYWRIGHT_ROOT;
  if (!modulePath) return;
  const { chromium } = createRequire(import.meta.url)(modulePath);
  const browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const page = await browser.newPage();
    await page.goto(origin + '/web/#data');
    await page.locator('#archive-model').selectOption(run);
    await page.locator('#archive-records li').filter({ hasText: '模型评估' }).first().getByRole('button', { name: '观看' }).click();
    await page.waitForFunction(name => document.querySelector('#race-record').value.startsWith('local~' + name + '~'), run);
    await page.getByRole('link', { name: '数据', exact: true }).click();
    await page.getByRole('button', { name: '实机跑（3D） ' + run, exact: true }).click();
    const feedback = page.locator('#scene-playback-status');
    const canvas = page.locator('#game-scene');
    await page.waitForFunction(() => {
      const game = document.querySelector('#game-scene').contentWindow.__kartRenderQaApp;
      return document.querySelector('#scene-playback-status').textContent.startsWith('无法播放') ||
        game?.presenter.stageName === 'TimeAttackStage' && game.session.cameraMode === 'drive' && game.engineRenderStats.triangles > 0;
    }, {}, { timeout: 90_000 });
    assert.ok(!(await feedback.textContent()).startsWith('无法播放'), await feedback.textContent());
    const pause = page.locator('#pause-3d');
    await pause.click();
    const frozen = await page.locator('#scene-run-readout').textContent();
    await setTimeout(400);
    assert.equal(await page.locator('#scene-run-readout').textContent(), frozen);
    await pause.click();
    await page.waitForFunction(() => document.querySelector('#game-scene').dataset.result ||
      document.querySelector('#scene-playback-status').textContent.startsWith('无法播放'), {}, { timeout: 50_000 });
    const value = await canvas.getAttribute('data-result');
    assert.ok(value, await feedback.textContent());
    assert.ok(JSON.parse(value).elapsedMs > 0);
    await page.getByRole('button', { name: '保存本局记录' }).click();
    await page.getByText('本局已保存。', { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('#race-record').value.startsWith('import~'));
    const saved = await page.locator('#race-record').inputValue();
    assert.match(saved, /^import~/);
    assert.ok((await api('/api/records/' + saved)).edges.length > 0);
  } finally {
    await browser.close();
  }
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  await browserPages();
  for (const route of ['provider-config', 'provider-check', 'suggest', 'approve', 'auto', 'learning-rate-lock']) {
    assert.match((await api('/api/tuning/' + route, {}, 409)).error, /该功能尚未开发完毕/);
  }
  const catalog = await api('/api/catalog');
  const track = catalog.tracks.find(row => row.id === 'village_R01');
  const source = { format: 'ppkdc-key-edges-v1', configuration: {
    ...track, track: track.id, kart: 373, engineGrade: 5, physicsFrameMs: 16, speed: 7,
    startSlot: 0, resourceVersion: 'p3553', personalNitro: true,
  }, edges: [[0, 2, 1]], outcome: 'timeout', durationMs: 1_800_192 };
  const { ids } = await api('/api/records', source, 201);
  assert.deepEqual((await api('/api/records', source, 201)).ids, ids);
  const imported = await api('/api/records/' + ids[0]);
  assert.deepEqual(imported.edges, source.edges);
  assert.equal(imported.configuration.kart, source.configuration.kart);
  assert.equal(imported.configuration.laps, track.laps);
  assert.equal(imported.durationMs, source.durationMs);
  const invalid = { ...source, edges: [[1, 2, 1]] };
  await api('/api/records', [source, invalid], 400);
  assert.equal((await api('/api/records/%2e%2e~bad', undefined, 404)).error, '找不到该局记录。');

  const create = { steps: 64, seed: 17, learningRate: 0.0003, cores: 1, settings };
  await api('/api/training', { ...create, fixedInterval: 100 }, 400);
  name = (await api('/api/training', { ...create, fixedInterval: 128 }, 202)).name;
  const active = await waitFor(async () => {
    const observed = await job();
    return observed?.progress >= 192 && observed.sealedSteps >= 128 && observed;
  });
  assert.equal(active.status, 'running');
  await api('/api/resources/tracks/disable', { id: 'village_R01' }, 409);
  await api('/api/resources/vehicles/disable', { id: 373 }, 409);
  const runningModel = await fetch(origin + '/api/models/' + name);
  assert.equal(runningModel.status, 200);
  assert.ok((await runningModel.arrayBuffer()).byteLength > 0);
  const records = await api('/api/records?run=' + name);
  assert.ok(records.rows.length > 0, 'Each completed training episode has a record.');
  const actual = await api('/api/records/' + records.rows[0].id);
  assert.equal(actual.stage, 'training');
  assert.ok(actual.edges.length > 0 && actual.durationMs >= 1000);
  await api('/api/training/' + name + '/pause', {}, 202);
  const paused = await waitFor(async () => {
    const stopped = await job();
    return stopped?.status === 'paused' && stopped;
  });
  const log = await readFile(join(area, 'jobs', name + '.log'), 'utf8');
  assert.match(log, /"steps": 128[^\n]*"sealed": true/);
  assert.match(log, /"steps": 64[^\n]*"sealed": false/);
  await api('/api/training/' + name + '/resume', { learningRate: 0.0004 }, 400);
  await api('/api/training/' + name + '/resume', {}, 202);
  await waitFor(async () => (await job())?.progress > paused.progress);
  await api('/api/training/' + name + '/pause', {}, 202);
  await waitFor(async () => (await job())?.status === 'paused');
  const exported = await fetch(origin + '/api/models/' + name);
  assert.equal(exported.status, 200, exported.status === 200 ? undefined : await exported.text());
  const pack = await exported.arrayBuffer();
  const upload = await fetch(origin + '/api/models', {
    method: 'POST', headers: { origin, 'Content-Type': 'application/zip' }, body: pack,
  });
  const pinned = await upload.json();
  assert.equal(upload.status, 201, JSON.stringify(pinned));
  const sourceName = name;
  name = pinned.name;
  assert.notEqual(pinned.name, sourceName);
  const importedJob = await job();
  assert.equal(importedJob.sealedSteps, pinned.steps);
  await api('/api/training/' + name + '/resume', {}, 202);
  await waitFor(async () => (await job())?.progress > importedJob.progress);
  await api('/api/training/' + name + '/pause', {}, 202);
  await waitFor(async () => (await job())?.status === 'paused');
  name = undefined;
  name = (await api('/api/training', create, 202)).name;
  await waitFor(async () => (await job())?.status === 'complete');
  await browserModel(name);
  name = undefined;
  console.log('LLM read-only, one-game round trip, fixed checkpoint interval and imported model resume passed.');
} finally {
  if (name) await writeFile(join(area, 'runs', name, 'pause.request'), '').catch(() => {});
  if (server.exitCode === null && !server.signalCode) {
    const closed = once(server, 'exit');
    server.kill();
    await closed;
  }
}
