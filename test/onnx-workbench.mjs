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
  await page.goto(origin + '/web/#live');
  const old = await page.evaluate(async () => {
    const { loadPolicy } = await import('/web-sim/browser-policy.mjs');
    const legacy = await loadPolicy('/api/runs/legacy-model');
    await legacy.release();
    return legacy.metadata.format;
  });
  assert.equal(old, 'ppkdc-speed-v1');
  const config = { ...evaluation.config, name: 'original-model' };
  await page.evaluate(detail => dispatchEvent(new CustomEvent('ppkdc-live-model', { detail })), config);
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
  console.log('Compatible legacy inference and corrupt ONNX rejection passed.');
} finally {
  await browser?.close();
  if (server.exitCode === null && !server.signalCode) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
}
