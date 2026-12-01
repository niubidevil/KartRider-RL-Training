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
const run = 'test-zip-only';
const dir = join(runs, run);
const configuration = { track: 'village_R01', kart: 373, laps: 2, engineGrade: 5 };
const race = { timeMs: 96, outcome: 'finished', crashes: 0, cruise: 150, raceRecord: 'eval-001' };
const file = join(dir, 'records', 'eval-001.json');
let server, browser;
try {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...keyRecording(configuration, [[0, 2, 1]], 'finished', 96), stage: 'evaluation' }));
  await writeFile(join(dir, 'policy.zip'), 'test archive');
  await writeFile(join(dir, 'evaluation.json'), JSON.stringify({ config: configuration, candidate: [race], baseline: [], steps: 64 }));
  await mkdir(join(runs, 'test-checkpoint-only'));
  await writeFile(join(runs, 'test-checkpoint-only', 'checkpoint.zip'), 'test checkpoint');
  server = spawn(process.execPath, ['web-sim/server.mjs'], { env: { ...process.env, PPKDC_PORT: String(port),
    PPKDC_RUNS_DIR: runs, PPKDC_STATE_DIR: join(scratch, 'jobs'), PPKDC_TUNING_DIR: join(scratch, 'tuning') },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server failed to start.'))]);
  const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
  browser = await chromium.launch({ executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  const page = await browser.newPage();
  await page.goto('http://localhost:' + port + '/web/#data');
  await page.locator('#archive-records li').waitFor();
  await page.locator('#archive-model').selectOption('test-checkpoint-only');
  assert.ok(await page.locator('#archive-delete-model').isEnabled());
  await page.locator('#archive-model').selectOption(run);
  await page.locator('#archive-delete-model').click();
  const dialog = page.locator('#archive-confirm');
  await dialog.getByRole('button', { name: '取消' }).click();
  await access(join(dir, 'policy.zip'));
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('模型已删除。', { exact: true }).waitFor();
  await assert.rejects(access(join(dir, 'policy.zip')), { code: 'ENOENT' });
  await access(file);
  await page.locator('#archive-records').getByRole('button', { name: '删除单局' }).click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('单局记录已删除。', { exact: true }).waitFor();
  await assert.rejects(access(file), { code: 'ENOENT' });
  await page.locator('#archive-model').selectOption('test-checkpoint-only');
  await page.locator('#archive-delete-model').click();
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await page.getByText('模型已删除。', { exact: true }).waitFor();
  await assert.rejects(access(join(runs, 'test-checkpoint-only', 'checkpoint.zip')), { code: 'ENOENT' });
  await page.goto('http://localhost:' + port + '/web/#training-llm');
  assert.ok(await page.locator('.catalog').isVisible());
  for (const id of ['course-picker', 'kart-picker']) {
    const picker = page.locator('#' + id);
    assert.equal(await picker.evaluate(element => element.open), false);
    await picker.locator('summary').click();
    assert.equal(await picker.evaluate(element => element.open), true);
  }
  assert.ok(await page.locator('#catalog-current-kart').isVisible());
  await page.getByRole('link', { name: '总览', exact: true }).click();
  await page.locator('.catalog').waitFor({ state: 'hidden' });
  console.log('Browser deletion with localhost, standalone archives, and collapsed training selectors passed.');
} finally {
  await browser?.close();
  if (server?.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
  await rm(scratch, { recursive: true, maxRetries: 3 });
}
