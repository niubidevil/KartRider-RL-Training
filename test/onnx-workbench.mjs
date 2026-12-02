import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { publishedFile } from '../web-sim/publication.mjs';

const area = resolve(await mkdtemp(join('.runtime', 'onnx-workbench-')));
const runs = join(area, 'runs');
const source = resolve('.runtime/refactor-baseline/onnx-original-model');
await mkdir(runs);
await cp(source, join(runs, 'original-model'), { recursive: true });
await cp(resolve('.runtime/test-fixtures/acceptance-exact-resume'), join(runs, 'legacy-model'), { recursive: true });
const evaluation = JSON.parse(await readFile(publishedFile(source, 'evaluation.json'), 'utf8'));
const expected = evaluation.standard.candidate;
assert.equal(expected.outcome, 'finished');
const port = process.env.PPKDC_ONNX_PORT ?? '8936';
const origin = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: port, PPKDC_RUNS_DIR: runs, PPKDC_STATE_DIR: join(area, 'jobs'),
    PPKDC_TUNING_DIR: join(area, 'tuning') },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
let browser;
try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/web/#training-manual', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.locator('#training-model option[value="original-model"]').waitFor({ state: 'attached' });
  await page.locator('#model-picker').click();
  const selectors = page.locator('#selection-gallery');
  const trainingModel = selectors.locator('[data-resource-id="original-model"]');
  await trainingModel.locator('.resource-preview[data-loaded]').waitFor({ timeout: 35_000 });
  await trainingModel.getByRole('button', { name: '选择 original-model' }).click();
  await page.locator('#training-model-photo').waitFor();
  assert.match(await page.locator('#training-model-title').textContent(), /original-model/);
  await page.locator('[data-nav=overview]').click();
  await page.locator('[data-nav=data]').click();
  await page.waitForURL('**/#data');
  await page.locator('#archive-model').selectOption('original-model');
  const sourceTraining = page.locator('#archive-records li').first().getByRole('button', { name: '来源训练' });
  await sourceTraining.press('Enter');
  const history = page.getByRole('dialog', { name: '训练历史' });
  const featured = history.getByRole('button', { name: '播放第 1 名 · 0:28.208' });
  await featured.waitFor();
  for (const [width, height] of [[320,640],[768,900],[1024,768],[1440,900]]) {
    await page.setViewportSize({ width, height });
    const fits = await history.evaluate(dialog => {
      const head = dialog.querySelector('.model-history-summary');
      const outer = dialog.getBoundingClientRect();
      return dialog.scrollWidth <= dialog.clientWidth && [...head.children].every(item => {
        const bounds = item.getBoundingClientRect();
        return bounds.left >= outer.left && bounds.right <= outer.right && bounds.top >= outer.top && bounds.bottom <= outer.bottom;
      });
    });
    assert.ok(fits, '图车、成绩和播放应完整出现在来源弹窗 · ' + width);
  }
  const loading = page.locator('#scene-loading');
  await page.evaluate(() => {
    window.loadingSteps = [];
    const step = document.getElementById('scene-loading-step');
    new MutationObserver(() => window.loadingSteps.push(step.textContent)).observe(step, { childList: true });
  });
  const firstOpen = performance.now();
  await featured.press('Enter');
  await loading.waitFor();
  assert.match(await loading.innerText(), /露天竞技场/);
  await page.locator('#scene-loading-photo').waitFor();
  assert.equal(await page.locator('#replay-return').innerText(), '返回训练历史');
  if (process.env.PPKDC_DESK_QA_DIR) {
    await page.locator('#scene-loading-step').filter({ hasText: /读取|载入|初始化/ }).waitFor();
    await page.screenshot({ path: join(process.env.PPKDC_DESK_QA_DIR, 'replay-loading.png') });
  }
  await page.waitForFunction(() => document.querySelector('#race-record').value.startsWith('local~original-model~'));
  const pause = page.locator('#pause-3d');
  await loading.waitFor({ state: 'hidden', timeout: 120000 });
  const firstFrame = (performance.now() - firstOpen) / 1000;
  await page.locator('#pause-3d:enabled').waitFor({ timeout: 120000 });
  const coldSeconds = (performance.now() - firstOpen) / 1000;
  assert.equal(await loading.isVisible(), false);
  const phases = await page.evaluate(() => window.loadingSteps);
  for (const stage of ['赛道数据','地图和车型资源','初始化比赛画面']) assert.ok(phases.some(phase => phase.includes(stage)), stage);
  await pause.click();
  assert.equal(await pause.innerText(), '继续');
  assert.match(await page.locator('#scene-playback-status').innerText(), /已暂停/);
  const readout = await page.locator('#scene-run-readout').innerText();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(await page.locator('#scene-run-readout').innerText(), readout);
  for (const [width,height] of [[1440,900],[320,640]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => scrollTo(0, 0));
    for (const id of ['game-scene', 'pause-3d']) {
      const bounds = await page.locator('#' + id).boundingBox();
      assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= height, id + ' first screen ' + width);
    }
  }
  assert.equal(await page.frameLocator('#game-scene').locator('.ks-language-picker:visible').count(), 0);
  await page.locator('#viewer-settings summary').press('Enter');
  await page.locator('#live-language').selectOption('en');
  assert.equal(await pause.innerText(), '继续');
  assert.equal(await page.locator('#scene-run-readout').innerText(), readout);
  await page.locator('#viewer-settings summary').press('Enter');
  await pause.click();
  await page.waitForFunction(() => document.querySelector('#game-scene').dataset.result, null, { timeout: 150_000 });
  assert.deepEqual(JSON.parse(await page.locator('#game-scene').getAttribute('data-result')),
    { finished: true, laps: 1, completedLaps: 1, section: expected.section, elapsedMs: expected.timeMs,
      crashes: expected.crashes, matches: true });
  console.log('Data → training history → actual archived game finished in the original 3D client.');
  await page.locator('#replay-return').click();
  await page.waitForFunction(() => document.querySelector('#model-history-dialog').open && document.activeElement.textContent.startsWith('播放第 1 名'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement.dataset.action === 'history');
  assert.ok(await sourceTraining.evaluate(button => button === document.activeElement));
  await page.evaluate(() => history.back());
  await page.waitForURL('**/#overview', { timeout: 10000 });
  const overviewPlay = page.locator('#all-best-records button').first();
  assert.ok((await overviewPlay.boundingBox()).height >= 44);
  await page.locator('#menu-toggle').press('Enter');
  await page.locator('[data-nav=data]').click();
  const record = page.locator('#archive-records li').first();
  const play = record.getByRole('button', { name: '播放回放' });
  for (const target of [play, sourceTraining, record.locator('summary')]) assert.ok((await target.boundingBox()).height >= 44);
  await page.setViewportSize({ width: 1440, height: 900 });
  await sourceTraining.press('Enter');
  await featured.waitFor();
  const repeatOpen = performance.now();
  await featured.press('Enter');
  await loading.waitFor();
  await loading.waitFor({ state: 'hidden', timeout: 120000 });
  const repeatFrame = (performance.now() - repeatOpen) / 1000;
  await page.locator('#pause-3d:enabled').waitFor({ timeout: 120000 });
  console.log('点击至画面就绪和可暂停（秒）', { firstFrame: firstFrame.toFixed(1), repeatFrame: repeatFrame.toFixed(1),
    firstPause: coldSeconds.toFixed(1), repeatPause: ((performance.now() - repeatOpen) / 1000).toFixed(1), phases });
  assert.equal(await page.frameLocator('#game-scene').locator('html').getAttribute('lang'), 'en');
  await page.evaluate(() => history.back());
  await page.waitForFunction(() => document.querySelector('#model-history-dialog').open && document.activeElement.textContent.startsWith('播放第 1 名'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement.dataset.action === 'history');
  await play.press('Enter');
  await loading.waitFor();
  assert.equal(await page.locator('#replay-return').innerText(), '返回模型成绩');
  await page.locator('#stop-3d').press('Enter');
  await page.locator('#scene-playback-status').filter({ hasText:'已停止' }).waitFor();
  assert.equal(await loading.isVisible(), false);
  await page.locator('#play-3d').press('Enter');
  await loading.waitFor();
  await page.locator('#replay-return').press('Enter');
  await page.waitForFunction(() => document.activeElement.dataset.action === 'play');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('link', { name: '实机回放', exact: true }).first().click();
  await page.locator('#model-mode').click();
  const old = await page.evaluate(async () => {
    const { loadPolicy } = await import('/web-sim/browser-policy.mjs');
    const legacy = await loadPolicy('/api/runs/legacy-model');
    await legacy.release();
    return legacy.metadata.format;
  });
  assert.equal(old, 'ppkdc-speed-v1');
  const config = { ...evaluation.config, name: 'original-model' };
  await page.locator('#live-model-picker').click();
  const liveModel = selectors.locator('[data-resource-id="original-model"]');
  await liveModel.locator('.resource-preview[data-loaded]').waitFor({ timeout: 35_000 });
  await liveModel.getByRole('button', { name: '选择 original-model' }).click();
  assert.match(await page.locator('#live-track-detail').textContent(), new RegExp(config.track));
  assert.match(await page.locator('#live-kart-detail').textContent(), new RegExp(config.kart));
  await page.locator('#live-track-picker').click();
  await selectors.getByRole('searchbox', { name: '按名称或编号查找地图' }).fill('village_R01');
  await selectors.locator('[data-resource-id="village_R01"] button').click();
  assert.ok(await page.locator('#play-live-model').isDisabled());
  await page.getByRole('button', { name: '使用 露天竞技场 / 正义 HT+' }).press('Enter');
  assert.equal(await page.locator('#play-live-model').isEnabled(), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'play-live-model');
  assert.match(await page.locator('#live-track-detail').innerText(), new RegExp(config.track));
  await page.locator('#live-kart-picker').click();
  await selectors.getByRole('heading', { name: '车型汇总' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#play-live-model').click();
  await page.waitForFunction(() => document.querySelector('#game-scene').dataset.result ||
    document.querySelector('#scene-playback-status').textContent.startsWith('无法播放'), null, { timeout: 150_000 });
  const encoded = await page.locator('#game-scene').getAttribute('data-result');
  assert.ok(encoded, await page.locator('#scene-playback-status').textContent());
  const result = JSON.parse(encoded);
  assert.deepEqual(result, { finished: true, laps: evaluation.config.laps, completedLaps: evaluation.config.laps,
    section: expected.section, elapsedMs: expected.timeMs, crashes: expected.crashes, matches: true });
  const [archive] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/records') && response.request().method() === 'POST'),
    page.locator('#save-live-record').click(),
  ]);
  assert.equal(archive.status(), 201, archive.ok() ? undefined : await archive.text());
  assert.equal((await archive.json()).ids.length, 1);
  console.log('Edge ONNX ran the original vehicle to the same finish as PyTorch.', JSON.stringify(result));

  await page.route('**/api/runs/original-model/policy.onnx?generation=*', async route => {
    const response = await route.fetch();
    const body = await response.body();
    body[0] ^= 1;
    await route.fulfill({ response, body });
  });
  const mismatch = await page.evaluate(async ({track, kart}) => {
    const { loadPolicy } = await import('/web-sim/browser-policy.mjs');
    try {
      await loadPolicy('/api/runs/original-model', track, kart);
    } catch (error) {
      return error.message;
    }
    return null;
  }, config);
  assert.match(mismatch, /ONNX 文件与封存声明不一致/);
  assert.deepEqual(errors, []);
  console.log('Compatible legacy inference and corrupt ONNX rejection passed.');
} finally {
  await browser?.close();
  if (server.exitCode === null && !server.signalCode) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
}
