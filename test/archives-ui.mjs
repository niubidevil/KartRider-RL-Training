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
  await writeFile(manual, JSON.stringify(keyRecording(configuration, [], 'timeout', 128)));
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
  browser = await chromium.launch({ executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  const page = await browser.newPage();
  await page.goto('http://localhost:' + port + '/web/#data');
  await page.locator('#archive-records li').first().waitFor();
  await page.locator('#archive-model').selectOption('test-checkpoint-only');
  assert.ok(await page.locator('#archive-delete-model').isEnabled());
  await page.locator('#archive-model').selectOption(run);
  const dialog = page.locator('#archive-confirm');
  await page.locator('#archive-records li').filter({ hasText: '0.128 秒' }).getByRole('button', { name: '删除单局' }).click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('单局记录已删除。', { exact: true }).waitFor();
  await assert.rejects(access(manual), { code: 'ENOENT' });
  await access(join(dir, 'policy.zip'));
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '取消' }).click();
  await access(join(dir, 'policy.zip'));
  await access(file);
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('模型及关联数据已删除。', { exact: true }).waitFor();
  await assert.rejects(access(dir), { code: 'ENOENT' });
  await assert.rejects(access(join(jobs, run + '.json')), { code: 'ENOENT' });
  await assert.rejects(access(join(jobs, run + '.log')), { code: 'ENOENT' });
  const modelOption = name => page.locator('#archive-model option[value="' + name + '"]');
  await modelOption(run).waitFor({ state: 'detached' });
  await page.getByText('暂无单局记录。', { exact: true }).waitFor();
  const afterDeletion = await page.request.get('http://localhost:' + port + '/api/status');
  assert.ok(afterDeletion.ok());
  const status = await afterDeletion.json();
  assert.equal(status.bestRaces.length, 0);
  assert.ok(!status.jobs.some(job => job.name === run));
  assert.ok(!status.archiveRuns.some(archive => archive.name === run));
  const deletedLog = await page.request.get('http://localhost:' + port + '/api/training/' + run + '/log');
  assert.equal(deletedLog.status(), 404);
  await page.locator('#archive-model').selectOption(orphan);
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await modelOption(orphan).waitFor({ state: 'detached' });
  await assert.rejects(access(join(jobs, orphan + '.json')), { code: 'ENOENT' });
  await assert.rejects(access(join(jobs, orphan + '.log')), { code: 'ENOENT' });
  await stopServer();
  await startServer();
  await page.reload();
  await page.locator('#archive-model').selectOption('test-checkpoint-only');
  assert.equal(await modelOption(run).count(), 0);
  assert.equal(await modelOption(orphan).count(), 0);
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('模型及关联数据已删除。', { exact: true }).waitFor();
  await assert.rejects(access(join(runs, 'test-checkpoint-only', 'checkpoint.zip')), { code: 'ENOENT' });
  const retentionRun = 'retention-example';
  const retentionDir = join(runs, retentionRun);
  const oldRecord = join(retentionDir, 'records', 'train-000000000064-aaaaaaaa.json');
  const kept = join(retentionDir, 'records', 'train-000000000128-aaaaaaaa.json');
  await mkdir(dirname(oldRecord), { recursive: true });
  await writeFile(join(retentionDir, 'evaluation.json'), JSON.stringify({ config: configuration, candidate: [], baseline: [] }));
  await writeFile(oldRecord, JSON.stringify(keyRecording(configuration, [], 'timeout', 112)));
  await writeFile(kept, JSON.stringify(keyRecording(configuration, [], 'finished', 96)));
  await page.locator('#archive-model').selectOption('');
  await page.getByRole('button', { name: '保存设置' }).waitFor();
  assert.equal(await page.getByLabel('保存上限（条）').inputValue(), '');
  await page.getByLabel('保存上限（条）').fill('1');
  await page.getByLabel('仅保留完赛记录').check();
  await page.getByRole('button', { name: '保存设置' }).click();
  await dialog.getByRole('button', { name: '取消' }).click();
  await access(oldRecord);
  await page.getByRole('button', { name: '保存设置' }).click();
  await dialog.getByRole('button', { name: '确认保存并清理' }).click();
  await page.getByText('设置已保存，已清理 1 条单局记录。').waitFor();
  await assert.rejects(access(oldRecord), { code: 'ENOENT' });
  await access(kept);
  await access(join(retentionDir, 'evaluation.json'));
  await page.reload();
  await page.waitForFunction(() => document.getElementById('retention-limit').value === '1');
  assert.ok(await page.getByLabel('仅保留完赛记录').isChecked());
  const next = join(retentionDir, 'records', 'train-000000000192-aaaaaaaa.json');
  await writeFile(next, JSON.stringify(keyRecording(configuration, [], 'finished', 80)));
  await page.locator('#archive-records li').filter({ hasText: '0.080 秒' }).waitFor();
  await assert.rejects(access(kept), { code: 'ENOENT' });
  await access(next);
  assert.equal((await page.request.get('http://localhost:' + port + '/api/records/local~' +
    retentionRun + '~train-000000000128-aaaaaaaa')).status(), 404);
  await page.goto('http://localhost:' + port + '/web/#training-manual');
  await page.locator('.catalog').waitFor();
  for (const id of ['course-picker', 'kart-picker']) {
    const picker = page.locator('#' + id);
    assert.equal(await picker.evaluate(element => element.open), false);
    await picker.locator('summary').click();
    assert.equal(await picker.evaluate(element => element.open), true);
  }
  assert.ok(await page.locator('#catalog-current-kart').isVisible());
  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.locator('.catalog').waitFor({ state: 'hidden' });
  console.log('Browser deletion, persistent replay retention, and collapsed training selectors passed.');
} finally {
  await browser?.close();
  await stopServer();
  await rm(scratch, { recursive: true, maxRetries: 3 });
}
