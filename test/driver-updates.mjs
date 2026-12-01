import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const area = await mkdtemp(resolve('.runtime', 'driver-updates-'));
const runs = join(area, 'runs');
const python = process.env.PPKDC_PYTHON ?? resolve('.runtime/python/Scripts/python.exe');
const train = (args) => execFileSync(python, args, { windowsHide: true, timeout: 150_000, stdio: 'pipe' });
let source = process.argv[2];
if (!source) {
  const original = join(area, 'original');
  train(['training/train.py', '--output', original, '--steps', '64', '--fastest-only',
    '--settings', JSON.stringify({ nSteps: 64, batchSize: 32, nEpochs: 1, stallSeconds: 1, timeoutSeconds: 16 })]);
  const index = JSON.parse(await readFile(join(original, 'publication.json')));
  source = join(original, 'generations', index.latest);
}
const expected = JSON.parse(await readFile(join(source, 'policy.json')));
const name = 'two-seals';
const run = join(runs, name);
const best = '000000000064-11111111', latest = '000000000064-22222222';
const bestDir = join(run, 'generations', best), latestDir = join(run, 'generations', latest);
const legacy = join(runs, 'shared-checkpoint');
for (const directory of [bestDir, latestDir, legacy]) await mkdir(directory, { recursive: true });
await writeFile(join(run, 'publication.json'), JSON.stringify({ version: 1, latest, generations: [best, latest],
  fastest: { generation: best, timeMs: 28000 } }));
await copyFile(join(source, 'policy.zip'), join(latestDir, 'policy.zip'));
await copyFile(join(source, 'evaluation.json'), join(latestDir, 'evaluation.json'));
await copyFile(join(source, 'checkpoint.zip'), join(bestDir, 'checkpoint.zip'));
train(['training/model_transfer.py', 'export', join(source, 'checkpoint.zip'), join(legacy, 'checkpoint.zip')]);
const shared = await readFile(join(legacy, 'checkpoint.zip'));
const port = process.env.PPKDC_DRIVER_TEST_PORT ?? '8986';
const origin = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, ['web-sim/server.mjs'], { env: { ...process.env,
  PPKDC_PORT: port, PPKDC_STATE_DIR: join(area, 'jobs'), PPKDC_RUNS_DIR: runs, PPKDC_ENABLE_LAN_WORKERS: '0' },
stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });

async function api(path, data, expectedStatus = 200) {
  const response = await fetch(origin + path, data === undefined ? {} : {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const json = await response.json();
  assert.equal(response.status, expectedStatus, JSON.stringify(json));
  return json;
}

async function testReplayEntries() {
  const modulePath = process.env.PPKDC_PLAYWRIGHT_ROOT;
  if (!modulePath) return;
  const { chromium } = createRequire(import.meta.url)(modulePath);
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage();
    await page.goto(origin + '/web/#live');
    await page.locator('#live-model-picker').click();
    const pick = page.locator('#selection-gallery [data-resource-id="shared-checkpoint"] button');
    await pick.click();
    assert.ok(await page.locator('#play-live-model').isEnabled());
    await page.evaluate(() => { location.hash = 'training-history'; });
    const row = page.locator('#history-list tr[data-job="shared-checkpoint"]');
    await row.locator('summary').click();
    await row.getByRole('button', { name: '实机跑（3D）' }).click();
    await page.waitForFunction(() => {
      const message = document.querySelector('#scene-playback-status').textContent;
      return message === '模型正在 KartSim 中驾驶。' || message.startsWith('无法播放');
    }, null, { timeout: 90_000 });
    assert.equal(await page.locator('#scene-playback-status').textContent(), '模型正在 KartSim 中驾驶。');
    console.log('Rebuilt tensor-only driver selected in the live gallery and drove in 3D via its history menu.');
  } finally { await browser.close(); }
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  assert.equal((await api('/api/status')).driverUpdates.pending, 3);
  assert.equal((await api('/api/drivers/update-missing', {}, 202)).total, 3);
  assert.equal((await api('/api/drivers/update-missing', {}, 202)).running, true);
  await api('/api/models/remove', { id: name }, 409);
  await api('/api/migration/export', {}, 409);
  const deadline = Date.now() + 150_000;
  let status;
  do {
    await setTimeout(300);
    status = (await api('/api/status')).driverUpdates;
  } while (status.running && Date.now() < deadline);
  assert.deepEqual(status, { pending: 0, running: false, completed: 3, total: 3, errors: [] });
  const members = (await api('/api/status')).models.flatMap(model => model.selections);
  const restored = members.find(member => member.name === 'shared-checkpoint');
  assert.equal(restored.hasPolicy, false);
  assert.equal(restored.liveGeneration, 'legacy');
  assert.equal(restored.track, expected.track);
  assert.equal(restored.kart, expected.kart);
  assert.equal(members.find(member => member.name === name).liveGeneration, best);
  for (const [id, generation] of [[name, latest], [name, best], ['shared-checkpoint', 'legacy']]) {
    const manifest = await api('/api/runs/' + id + '/policy.json?generation=' + generation);
    assert.deepEqual(manifest.probes, expected.probes);
    assert.equal(manifest.onnxSha256, expected.onnxSha256);
    const binary = await fetch(origin + '/api/runs/' + id + '/policy.onnx?generation=' + generation);
    assert.equal(binary.status, 200);
  }
  assert.deepEqual(await readFile(join(legacy, 'checkpoint.zip')), shared);
  assert.deepEqual(await readFile(join(latestDir, 'policy.zip')), await readFile(join(source, 'policy.zip')));
  assert.equal((await api('/api/drivers/update-missing', {}, 202)).total, 0);
  await testReplayEntries();
  console.log('Latest, fastest and legacy tensor-only drivers restored with the same probes and ONNX hash.');
} finally {
  server.kill();
}
