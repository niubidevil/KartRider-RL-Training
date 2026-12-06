import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pinnedGameRevision } from '../web-sim/recording-format.mjs';
import { techniqueFields, techniqueMetrics } from '../web-sim/technique-metrics.mjs';

const root = resolve('.runtime/refactor-baseline');
const area = await mkdtemp(join('.runtime', 'replay-protocol-'));
const port = process.env.PPKDC_REPLAY_TEST_PORT ?? '8925';
const origin = 'http://127.0.0.1:' + port;
const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
const source = JSON.parse(await readFile(join(root, 'reference-edges.json'), 'utf8'));
const expected = JSON.parse(await readFile(join(root, 'fixed-physics.json'), 'utf8'));
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: port, PPKDC_GAME_REVISION: pinnedGameRevision,
    PPKDC_STATE_DIR: resolve(area, 'jobs'), PPKDC_RUNS_DIR: resolve(area, 'runs'),
    PPKDC_TUNING_DIR: resolve(area, 'tuning'), PPKDC_RESOURCE_REGISTRY: resolve(area, 'resources') },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
const upload = data => fetch(origin + '/api/records', {
  method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
});
const readRecord = async id => (await fetch(origin + '/api/records/' + id)).json();
let browser;
try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  const response = await upload(source);
  assert.equal(response.status, 201, response.ok ? undefined : await response.text());
  const [id] = (await response.json()).ids;
  const record = await readRecord(id);
  assert.equal(record.importInfo.source, 'kartsim-train-reference');
  assert.equal(record.configuration.startBoost, true);
  assert.equal(record.configuration.nitroInventory, true);
  assert.equal(record.outcome, 'finished');
  assert.deepEqual(record.edges, source.edges);
  const analysisPath = origin + '/api/records/' + id + '/techniques';
  const analysisResponse = await fetch(analysisPath);
  assert.equal(analysisResponse.status, 200, analysisResponse.ok ? undefined : await analysisResponse.text());
  const checked = await analysisResponse.json();
  assert.equal(checked.version, 1);
  assert.equal(techniqueMetrics.flatMap(([, group]) => group).length, 24);
  assert.equal(Object.keys(checked.metrics).length, 24);
  assert.equal(checked.fields.length, 18);
  assert.deepEqual(checked.fields, techniqueFields);
  assert.ok(checked.metrics.launchPeak > 200 && checked.metrics.launchDistance > 100);
  assert.ok(checked.metrics.miniBoostUse > 0 && checked.metrics.miniBoostUse <= 100);
  assert.ok(checked.metrics.miniBoostGap !== null && checked.metrics.miniBoostOverwrite > 0);
  assert.ok(checked.metrics.entryRetention > 0 && checked.metrics.longBendSpeed > 0);
  const csv = await fetch(analysisPath + '?format=csv');
  assert.equal(csv.status, 200);
  const rows = (await csv.text()).trimEnd().split('\n').map(line => line.split(','));
  assert.deepEqual(rows.shift(), ['timeMs', ...techniqueFields]);
  assert.equal(rows.length, 5771);
  assert.ok(rows.every((row, tick) => row.length === 19 && Number(row[0]) === tick * 16));
  console.log('参考回放生成 24 项评测指标和 5,771 行逐拍监测。');
  const exported = await upload(record);
  assert.deepEqual((await exported.json()).ids, [id]);
  const unknown = await upload({ ...source, edges: source.edges.slice(0, 5) });
  assert.equal(unknown.status, 201);
  assert.deepEqual(await unknown.json(), { ids: [], discarded: 1 });
  assert.equal((await upload({ ...source, format: 'unknown-v77' })).status, 400);
  assert.equal((await upload({ ...source, edges: [[0, 99, 1]] })).status, 400);
  assert.equal((await upload({ ...source, configuration: { ...source.configuration, trackHash: '0'.repeat(64) } })).status, 400);

  browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage();
  await page.goto(origin + '/web/#live');
  const traced = await page.evaluate(async record => {
    const { createRace, decodeSelectedTrack } = await import('/web-sim/kartsim.mjs');
    const { keyReplay } = await import('/web-sim/recording.mjs');
    const catalog = await (await fetch('/api/catalog')).json();
    const config = record.configuration;
    const track = catalog.tracks.find(row => row.id === config.track);
    const profile = await (await fetch('/api/kart/profile?kart=' + config.kart)).json();
    const bytes = await (await fetch('/api/track/model?track=' + config.track)).arrayBuffer();
    const race = await createRace(await decodeSelectedTrack(new Uint8Array(bytes), track), config.kart,
      { ...config, physics: record.raceProtocol.definition.physics, vehicleData: profile });
    try {
      const replay = keyReplay(race, record);
      const monitor = race.monitorTechniques();
      let state = race.state();
      const trace = [];
      while (!replay.done(state)) {
        state = replay.step(state);
        const p = state.position;
        const v = race.kart.body.linearVelocity;
        trace.push(JSON.stringify([p.x, p.y, p.z, v.x, v.y, v.z]) + '\n');
      }
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(trace.join('')));
      return { state, digest: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''),
        metrics: monitor.result().metrics };
    } finally {
      race.dispose();
    }
  }, record);
  assert.equal(traced.digest, expected.positionAndVelocitySha256);
  assert.deepEqual(traced.state, expected.finish);
  for (const [key, value] of Object.entries(checked.metrics)) {
    if (Number.isFinite(value)) assert.ok(Math.abs(traced.metrics[key] - value) < 1e-6, key);
    else assert.deepEqual(traced.metrics[key], value, key);
  }
  console.log('训练端与浏览器驾驶指标一致，原车物理逐拍散列一致', traced.digest);

  await page.evaluate(id => dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: '', id, autoplay: false } })), id);
  await page.waitForFunction(id => document.querySelector('#race-record').value === id, id);
  assert.match(await page.locator('#scene-status').textContent(), /KartSim-Train 参考 · 原车物理/);
  assert.ok(await page.locator('#live-model-config').isHidden());
  await page.getByRole('button', { name: '驾驶分析' }).click();
  await page.getByText('驾驶评测 · 24 项指标').waitFor();
  const techniquePanel = page.getByRole('region', { name: '单局驾驶分析' });
  assert.equal(await techniquePanel.locator('dt').count(), 24);
  assert.equal(await techniquePanel.getByRole('link', { name: '导出逐拍监测 CSV' }).getAttribute('href'),
    '/api/records/' + id + '/techniques?format=csv');
  await page.getByRole('button', { name: '播放回放' }).click();
  await page.waitForFunction(() => document.querySelector('#scene-playback-status').textContent === 'KartSim 正在播放本局。',
    null, { timeout: 100_000 });
  const pause = page.locator('#pause-3d');
  await pause.click();
  const readout = page.locator('#scene-run-readout');
  const stopped = await readout.textContent();
  await page.waitForTimeout(350);
  assert.equal(await readout.textContent(), stopped);
  await pause.click();
  await page.waitForFunction(() => document.querySelector('#game-scene').dataset.result, null, { timeout: 180_000 });
  const result = JSON.parse(await page.locator('#game-scene').getAttribute('data-result'));
  assert.deepEqual(result, { finished: true, laps: 2, completedLaps: 2, section: 0, elapsedMs: 92320, crashes: 0, matches: true });
  assert.match(await page.locator('#scene-playback-status').textContent(), /1:32\.320.*1:32\.304/);
  console.log('原版 3D 暂停、继续和双计时通过', JSON.stringify(result));
} finally {
  await browser?.close();
  if (server.exitCode === null && !server.signalCode) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
}
