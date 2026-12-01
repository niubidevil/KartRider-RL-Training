import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pinnedGameRevision } from '../web-sim/recording-format.mjs';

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
  const exported = await upload(record);
  assert.deepEqual((await exported.json()).ids, [id]);
  const unknown = await upload({ ...source, edges: source.edges.slice(0, 5) });
  assert.equal(unknown.status, 201);
  const unknownRecord = await readRecord((await unknown.json()).ids[0]);
  assert.equal(unknownRecord.importInfo.source, 'unknown');
  assert.equal(unknownRecord.outcome, 'unverified');
  assert.deepEqual(unknownRecord.edges, source.edges.slice(0, 5));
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
      let state = race.state();
      const trace = [];
      while (!replay.done(state)) {
        state = replay.step(state);
        const p = state.position;
        const v = race.kart.body.linearVelocity;
        trace.push(JSON.stringify([p.x, p.y, p.z, v.x, v.y, v.z]) + '\n');
      }
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(trace.join('')));
      return { state, digest: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') };
    } finally {
      race.dispose();
    }
  }, record);
  assert.equal(traced.digest, expected.positionAndVelocitySha256);
  assert.deepEqual(traced.state, expected.finish);
  console.log('Node 与 Edge 原车物理逐拍散列一致', traced.digest);

  await page.evaluate(id => dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: '', id } })), id);
  await page.waitForFunction(id => document.querySelector('#race-record').value === id, id);
  assert.match(await page.locator('#scene-status').textContent(), /KartSim-Train 参考 · 原车物理/);
  await page.locator('#play-3d').click();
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
  assert.match(await page.locator('#scene-playback-status').textContent(), /92\.320.*92\.304/);
  console.log('原版 3D 暂停、继续和双计时通过', JSON.stringify(result));
} finally {
  await browser?.close();
  if (server.exitCode === null && !server.signalCode) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
}
