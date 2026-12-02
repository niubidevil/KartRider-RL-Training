import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { keyRecording } from '../web-sim/recording-format.mjs';

const runtime = resolve('.runtime');
const scratch = await mkdtemp(join(runtime, 'archive-ui-'));
assert.equal(dirname(scratch), runtime);
const port = Number(process.env.PPKDC_ARCHIVE_UI_PORT ?? 8951);
const origin = 'http://127.0.0.1:' + port;
const runs = join(scratch, 'runs');
const jobs = join(scratch, 'jobs');
const run = 'test-zip-only';
const orphan = 'test-old-deletion';
const dir = join(runs, run);
const configuration = { track: 'village_R01', kart: 373, laps: 2, engineGrade: 5 };
const race = { timeMs: 96, outcome: 'finished', crashes: 0, cruise: 150, raceRecord: 'eval-001' };
const file = join(dir, 'records', 'eval-001.json');
let server, browser;
async function startServer() {
  server = spawn(process.execPath, ['web-sim/server.mjs'], { env: { ...process.env, PPKDC_PORT: String(port),
    PPKDC_RUNS_DIR: runs, PPKDC_STATE_DIR: jobs, PPKDC_TUNING_DIR: join(scratch, 'tuning') },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server failed to start.'))]);
}
async function stopServer() {
  if (server?.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
}
try {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...keyRecording(configuration, [[0, 2, 1]], 'finished', 96), stage: 'evaluation' }));
  const manual = join(dir, 'records', 'train-000000000064-aaaaaaaa.json');
  const second = join(dir, 'records', 'eval-002.json');
  await writeFile(manual, JSON.stringify(keyRecording(configuration, [], 'timeout', 128)));
  await writeFile(second, JSON.stringify({ ...keyRecording(configuration, [], 'finished', 128), stage: 'evaluation' }));
  await writeFile(join(dir, 'policy.zip'), 'test archive');
  await writeFile(join(dir, 'evaluation.json'), JSON.stringify({ config: configuration, candidate: [race], baseline: [], steps: 64 }));
  await mkdir(join(runs, 'test-checkpoint-only'));
  await writeFile(join(runs, 'test-checkpoint-only', 'checkpoint.zip'), 'test checkpoint');
  await mkdir(jobs);
  for (const name of [run, orphan]) {
    await writeFile(join(jobs, name + '.json'), JSON.stringify({ name, steps: 64, ...configuration }));
    await writeFile(join(jobs, name + '.log'), '{"event":"complete","steps":64}\n');
  }
  await startServer();
  const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
  browser = await chromium.launch({ executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--disable-background-networking'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(90_000);
  await page.goto(origin + '/web/#data', { waitUntil: 'domcontentloaded' });
  await page.locator('#archive-model').selectOption(run);
  await page.locator('#archive-records li').first().waitFor();
  await page.locator('#archive-model').selectOption('test-checkpoint-only');
  assert.ok(await page.locator('#archive-delete-model').isEnabled());
  await page.locator('#archive-model').selectOption(run);
  const dialog = page.locator('#archive-confirm');
  async function openModelMenu() { if (!await page.locator('#archive-delete-model').isVisible()) await page.locator('#archive-model-menu summary').click(); }
  const secondRow = page.locator('#archive-records li').filter({ hasText: '0:00.128' });
  await secondRow.locator('summary').click();
  await secondRow.getByRole('button', { name: '删除单局' }).click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('游戏记录已删除。', { exact: true }).waitFor();
  await assert.rejects(access(second), { code: 'ENOENT' });
  await assert.rejects(access(manual), { code: 'ENOENT' });
  await access(join(jobs, 'legacy-game-records', run, 'records', 'train-000000000064-aaaaaaaa.json'));
  await access(join(dir, 'policy.zip'));
  await openModelMenu();
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '取消' }).click();
  await access(join(dir, 'policy.zip'));
  await access(file);
  await openModelMenu();
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('模型及关联数据已删除。', { exact: true }).waitFor();
  await assert.rejects(access(dir), { code: 'ENOENT' });
  await assert.rejects(access(join(jobs, run + '.json')), { code: 'ENOENT' });
  await assert.rejects(access(join(jobs, run + '.log')), { code: 'ENOENT' });
  const modelOption = name => page.locator('#archive-model option[value="' + name + '"]');
  await modelOption(run).waitFor({ state: 'detached' });
  await page.locator('#archive-status').filter({ hasText: /首次正式完赛后|暂无独立成绩/ }).waitFor();
  const afterDeletion = await page.request.get(origin + '/api/status');
  assert.ok(afterDeletion.ok());
  const status = await afterDeletion.json();
  assert.equal(status.bestRaces.length, 0);
  assert.ok(!status.jobs.some(job => job.name === run));
  assert.ok(!status.archiveRuns.some(archive => archive.name === run));
  const deletedLog = await page.request.get(origin + '/api/training/' + run + '/log');
  assert.equal(deletedLog.status(), 404);
  await page.locator('#archive-model').selectOption(orphan);
  await openModelMenu();
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await modelOption(orphan).waitFor({ state: 'detached' });
  await assert.rejects(access(join(jobs, orphan + '.json')), { code: 'ENOENT' });
  await assert.rejects(access(join(jobs, orphan + '.log')), { code: 'ENOENT' });
  await stopServer();
  await startServer();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#archive-model').selectOption('test-checkpoint-only');
  assert.equal(await modelOption(run).count(), 0);
  assert.equal(await modelOption(orphan).count(), 0);
  await openModelMenu();
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('模型及关联数据已删除。', { exact: true }).waitFor();
  await assert.rejects(access(join(runs, 'test-checkpoint-only', 'checkpoint.zip')), { code: 'ENOENT' });
  const retention = await page.request.get(origin + '/api/records/retention');
  assert.deepEqual(await retention.json(), { maxRecords: 10, finishedOnly: true, ranked: true });
  await page.goto(origin + '/web/#training-manual', { waitUntil: 'domcontentloaded' });
  await page.locator('.training-panel .catalog').waitFor();
  await page.waitForFunction(() => ['model-picker', 'course-picker'].every(id => !document.getElementById(id).disabled));
  const gallery = page.locator('#selection-gallery');
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [id, noun] of [['model-picker', '模型'], ['course-picker', '地图'], ['kart-picker', '车型']]) {
      const picker = page.locator('#' + id);
      await picker.press('Enter');
      await gallery.getByRole('heading', { name: noun + '汇总' }).waitFor();
      assert.ok(await gallery.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 2), `${noun} at ${width}`);
      await page.keyboard.press('Escape');
      await gallery.waitFor({ state: 'hidden' });
      assert.ok(await picker.evaluate(button => document.activeElement === button));
    }
  }
  assert.ok(await page.locator('#catalog-current-kart').isVisible());
  await page.locator('#course-picker').click();
  await gallery.getByRole('button', { name: /^城镇 / }).click();
  await gallery.getByRole('heading', { name: '城镇', exact: true }).waitFor();
  await gallery.getByRole('searchbox', { name: '按名称或编号查找地图' }).fill('village_F01');
  await gallery.locator('[data-resource-id="village_F01"] button').click();
  assert.match(await page.locator('#catalog-course-spec').textContent(), /village_F01.*1 圈/);
  await page.locator('#kart-picker').click();
  await gallery.getByRole('button', { name: /^11代 V1 / }).click();
  await gallery.getByRole('searchbox', { name: '按名称或编号查找车型' }).fill('1466');
  await gallery.locator('[data-resource-id="1466"] button').click();
  assert.match(await page.locator('#catalog-current-kart').textContent(), /游侠 V1.*1466/);
  await page.goto(origin + '/web/#resources-tracks', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^城镇 / }).click();
  await page.getByRole('heading', { name: '城镇', exact: true }).waitFor();
  await page.getByRole('searchbox', { name: '按名称或编号查找地图' }).fill('village_F01');
  await page.locator('#resources-content [data-resource-id="village_F01"] .resource-preview[data-loaded]').waitFor();
  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.locator('.training-panel .catalog').waitFor({ state: 'hidden' });
  console.log('Archive deletion and legacy backup passed. Three galleries fit four widths and return keyboard focus.');
} finally {
  await browser?.close();
  await stopServer();
  await rm(scratch, { recursive: true, maxRetries: 3 });
}
