import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { register } from '../.runtime/KartSim-main/client/node_modules/tsx/dist/esm/api/index.mjs';
import { prepareTrackRuntime } from '../web-sim/prepare-track-runtime.mjs';
import { gameRoot, registerGameImports } from '../web-sim/game-version.mjs';
import { keyRecording } from '../web-sim/recording-format.mjs';

const area = await mkdtemp(join('.runtime', 'complete-race-'));
process.env.PPKDC_RESOURCE_REGISTRY = resolve(area, 'resources');
await prepareTrackRuntime();
registerGameImports();
await import(pathToFileURL(join(gameRoot, 'client/src/physics/node-raw-test-hook.mjs')).href);
register();
const [{ createRace }, { loadNodeRoad }, { requireSelection }] = await Promise.all([
  import('../web-sim/kartsim.mjs'), import('../web-sim/load-node.mjs'), import('../web-sim/race-catalog.mjs'),
]);
const core = process.env.PPKDC_PLAYWRIGHT_ROOT;
if (!core) throw new Error('Set PPKDC_PLAYWRIGHT_ROOT to the installed Playwright package.');
const { chromium } = createRequire(import.meta.url)(core);
const port = Number(process.env.PPKDC_LIVE_TEST_PORT ?? 8911);
const origin = 'http://127.0.0.1:' + port;
const env = { ...process.env, PPKDC_PORT: String(port), PPKDC_STATE_DIR: resolve(area, 'jobs'),
  PPKDC_RUNS_DIR: resolve(area, 'runs'), PPKDC_TUNING_DIR: resolve(area, 'tuning') };
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
let browser;

async function importCustomRace() {
  const client = join(gameRoot, 'client/src');
  const load = path => import(pathToFileURL(join(client, path)).href);
  const [{ newDesign }, { buildCustomTrack }, { encodeMapPackage }, { encodePng }] = await Promise.all([
    load('mapeditor/design.ts'), load('mapeditor/track-builder.ts'), load('mapeditor/map-package.ts'),
    load('mapeditor/png.ts'),
  ]);
  const design = newDesign('PPKDC 试验环线');
  design.id = 'ppkdc0001';
  design.laps = 3;
  design.roads.push({ id: 'loop', name: '环线', closed: true, route: true, width: 28, uvLength: 16, thickness: 1,
    points: Array.from({ length: 12 }, (_, i) => {
      const angle = i / 12 * Math.PI * 2;
      return { x: 105 * Math.cos(angle), y: 82 * Math.sin(angle), z: 0 };
    }),
    surface: { track: 'ppkdc', name: 'road', road: [] }, walls: { left: null, right: null },
  });
  const texture = encodePng(2, 2, Uint8Array.from([70, 88, 102, 255, 76, 94, 108, 255, 76, 94, 108, 255, 70, 88, 102, 255]));
  const library = { get() {}, findSibling() {}, async trackMetadata() {} };
  const built = await buildCustomTrack(design, { library, formats: { sn: () => ({ status: 'found', extension: 'png',
    entry: { virtualPath: 'local/road.png', bytes: async () => texture } }) } });
  const pack = encodeMapPackage({ design, container: built.container, summary: { roadExtent: built.roadExtent }, thumb: texture });
  const response = await fetch(origin + '/api/resources/tracks/import', { method: 'POST', headers: { origin }, body: pack });
  assert.equal(response.status, 201, response.ok ? undefined : await response.text());
  const { id: track } = await response.json();
  assert.equal(track, 'custom_ppkdc0001');

  const positions = new Float32Array([-0.8, 0, -1.3, 0.8, 0, -1.3, 0, 0.95, 1.2, -0.8, 0, 1.2, 0.8, 0, 1.2, 0, 0.95, -1.3]);
  const bin = Buffer.from(positions.buffer);
  const metadata = JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }], materials: [{ doubleSided: true }],
    buffers: [{ byteLength: bin.length }], bufferViews: [{ buffer: 0, byteLength: bin.length, target: 34962 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 6, type: 'VEC3', min: [-0.8, 0, -1.3], max: [0.8, 0.95, 1.2] }],
  });
  const json = Buffer.from(metadata.padEnd(Math.ceil(metadata.length / 4) * 4));
  const glb = Buffer.alloc(28 + json.length + bin.length);
  glb.write('glTF');
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(json.length, 12);
  glb.write('JSON', 16);
  json.copy(glb, 20);
  glb.writeUInt32LE(bin.length, 20 + json.length);
  glb.writeUInt32LE(0x004e4942, 24 + json.length);
  bin.copy(glb, 28 + json.length);
  const vehicle = { format: 'ppkdc-kart-v1', title: 'PPKDC 试验车', id: 2000000001, baseVehicle: 373, glb: glb.toString('base64') };
  const install = data => fetch(origin + '/api/resources/vehicles/import', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const imported = await install(vehicle);
  assert.equal(imported.status, 201, imported.ok ? undefined : await imported.text());
  assert.equal((await imported.json()).id, vehicle.id);
  assert.equal((await install({ ...vehicle, glb: 'AAAA' })).ok, false);
  assert.equal((await install({ ...vehicle, dimensions: { rawHalfWidth: 1.01 } })).ok, false);
  return [track, vehicle.id];
}

function capture(race, selection) {
  const edges = [];
  race.onEdges = (frame, updates) => edges.push(...updates.map(input => [frame, input.action, Number(input.down)]));
  const visited = new Map();
  let step = race.state();
  let firstCrossing = step.lap === 1 ? step.timeMs : undefined;
  while (!step.finished && step.timeMs < 480_000) {
    if (!visited.has(step.lap)) visited.set(step.lap, new Set());
    visited.get(step.lap).add(step.section);
    step = race.followCourse(0, 150);
    if (step.lap === 1 && firstCrossing === undefined) firstCrossing = step.timeMs;
  }
  assert.ok(step.finished, selection.track);
  assert.equal(step.lap, selection.laps + 1);
  for (let lap = 1; lap <= selection.laps; lap += 1) assert.equal(visited.get(lap).size, race.road.sections.length);
  return { firstCrossing, record: { ...keyRecording({ ...selection, engineGrade: race.engineGrade, startBoost: false, nitroInventory: false },
    edges, 'finished', step.timeMs), stage: 'practice', crashes: step.crashes, section: step.section } };
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 810, height: 760 } });
  const errors = [];
  const diagnostics = [];
  const nativeAssets = new Set();
  page.on('pageerror', message => errors.push(message.message));
  page.on('console', message => {
    if (['error', 'warning'].includes(message.type())) diagnostics.push(message.text());
  });
  page.on('response', response => {
    const uri = new URL(response.url());
    if (response.status() >= 400) diagnostics.push(response.status() + ' ' + response.url());
    else if (uri.origin === origin && uri.pathname.startsWith('/p3553/')) nativeAssets.add(decodeURIComponent(uri.pathname.slice(7)));
  });
  await page.goto(origin + '/web/#live');
  const cases = (process.env.PPKDC_LIVE_TEST_TRACKS?.split(',') ?? ['village_F01', 'village_R01']).filter(Boolean)
    .map(id => [id, 373]);
  if (process.env.PPKDC_TEST_CUSTOM_ASSETS === '1') cases.push(await importCustomRace());
  const { vehicleById } = await import('../web-sim/race-catalog.mjs');
  let verifyMissingAssets = process.env.PPKDC_TEST_NATIVE_MISSING_ASSET === '1';
  for (const [id, kart] of cases) {
    const selection = requireSelection({ track: id, kart });
    const vehicle = vehicleById(kart);
    const vehicleData = vehicle.custom ? { spec: vehicle.physics, visual: vehicle.visual, dimensions: vehicle.dimensions } : undefined;
    const race = await createRace(await loadNodeRoad(id), kart, { vehicleData });
    let record;
    let firstCrossing;
    try { ({ record, firstCrossing } = capture(race, selection)); } finally { race.dispose(); }
    await writeFile(join(area, id + '.json'), JSON.stringify(record));
    const response = await fetch(origin + '/api/records', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(record),
    });
    assert.equal(response.status, 201, response.ok ? undefined : await response.text());
    const [recordId] = (await response.json()).ids;
    assert.ok(recordId, '导入的正式完赛应进入独立目录');
    await page.waitForFunction(() => document.documentElement.dataset.page === 'live');
    await page.evaluate(id => dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: '', id, autoplay: false } })), recordId);
    await page.waitForFunction(id => document.querySelector('#race-record').value === id, recordId);
    if (verifyMissingAssets) {
      const asset = /\/p3553\/stage_common\.rho(?:\?.*)?$/;
      await page.route(asset, route => route.fulfill({ status: 404 }));
      await page.locator('#play-3d').click();
      const prepare = page.getByRole('button', { name: '下载所缺资源' });
      await prepare.waitFor({ timeout: 115_000 });
      assert.match(await page.locator('#scene-playback-status').textContent(), /stage_common\.rho/);
      await page.unroute(asset);
      await prepare.click();
      verifyMissingAssets = false;
    } else {
      await page.locator('#play-3d').click();
    }
    await page.waitForFunction(({ kart, laps }) => {
      const frame = document.querySelector('#game-scene');
      const status = document.querySelector('#scene-playback-status').textContent;
      if (status.startsWith('无法播放')) return true;
      const game = frame.contentWindow.__kartRenderQaApp;
      return status === 'KartSim 正在播放本局。' && game?.presenter.stageName === 'TimeAttackStage' &&
        game.session.selection.vehicleItemId === kart && game.track.data.lapTarget === laps &&
        (kart < 2_000_000_000 || game.kartView.modelMount.getObjectByName('ppkdc-custom-kart-' + kart)?.visible) &&
        game.presenter.currentRaceStage.ui.gameplayUi && game.session.tachometer && game.session.characterRender &&
        game.session.cameraMode === 'drive' && game.engineRenderStats.triangles > 0;
    }, { kart, laps: selection.laps }, { timeout: 100_000 }).catch(async error => {
      const state = await page.evaluate(() => {
        const game = document.querySelector('#game-scene').contentWindow.__kartRenderQaApp;
        return { status: document.querySelector('#scene-playback-status').textContent, stage: game?.presenter.stageName,
          race: game?.session.selection, phase: game?.session.lifecycle.phase, halted: game?.shell.halted,
          loading: game?.hud?.debugTextList?.textContent };
      });
      throw new Error(JSON.stringify({ state, errors, diagnostics }, null, 2), { cause: error });
    });
    if (await page.locator('#scene-playback-status').textContent().then(message => message.startsWith('无法播放'))) {
      assert.fail(await page.locator('#scene-playback-status').textContent());
    }
    const loading = page.frameLocator('#game-scene').locator('[data-hud=startup-loading]');
    assert.equal(await loading.getAttribute('aria-hidden'), 'true', 'The original Loading overlay must dismiss when racing starts.');
    await page.waitForFunction(() => {
      const game = document.querySelector('#game-scene').contentWindow;
      const overlay = game.document.querySelector('[data-hud=startup-loading]');
      return game.getComputedStyle(overlay).opacity === '0' &&
        !overlay.contains(game.document.elementFromPoint(game.innerWidth / 2, game.innerHeight / 2));
    }, null, { timeout: 5000 });
    assert.ok(await page.evaluate(() => {
      const physics = document.querySelector('#game-scene').contentWindow.__kartRenderQaApp.session.physics;
      const slot = physics.runtime.animationSlot;
      physics.setAnimationSlot((slot + 1) % 7);
      return physics.runtime.animationSlot === slot && physics.timeAttackTachometerAnimationState() === (slot + 1) % 7;
    }), 'Displayed animation must not change the fixed-step transform-booster slot.');
    const start = performance.now();
    if (process.env.PPKDC_ACCELERATE_PLAYBACK === '1') {
      await page.clock.install();
      for (let i = 0; i < 600 && !(await page.locator('#game-scene').getAttribute('data-result')); ++i) {
        await page.clock.runFor(1000);
      }
    }
    await page.waitForFunction(() => document.querySelector('#game-scene').dataset.result ||
      document.querySelector('#scene-playback-status').textContent.startsWith('无法播放'), {},
    { timeout: record.durationMs * 3 + 30_000 }).catch(async error => {
      throw new Error(await page.locator('#scene-playback-status').textContent() + ' · ' +
        await page.locator('#scene-run-readout').textContent(), { cause: error });
    });
    assert.ok(await page.locator('#game-scene').getAttribute('data-result'), await page.locator('#scene-playback-status').textContent());
    const result = JSON.parse(await page.locator('#game-scene').getAttribute('data-result'));
    const playbackWallTime = performance.now() - start;
    assert.deepEqual(result, { finished: true, laps: selection.laps, completedLaps: selection.laps, section: record.section,
      elapsedMs: record.durationMs, crashes: record.crashes, matches: true });
    const lapTimes = [...(await page.locator('#live-laps').textContent()).matchAll(/第 \d+ 圈 (\d+):(\d{2})\.(\d{3})/g)]
      .map(([, minutes, seconds, ms]) => (Number(minutes) * 60 + Number(seconds)) * 1000 + Number(ms));
    assert.equal(lapTimes.length, selection.laps);
    assert.equal(lapTimes.reduce((total, time) => total + time, 0), record.durationMs - firstCrossing);
    const originalBestLap = await page.evaluate(() =>
      document.querySelector('#game-scene').contentWindow.__kartRenderQaApp.session.lifecycle.bestLapMs);
    assert.equal(Math.min(...lapTimes), originalBestLap);
    assert.ok(await page.locator('#live-map').evaluate(canvas =>
      canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((value, index) => index % 4 === 3 && value > 0)));
    await page.waitForFunction(({ duration, crashes }) => {
      const game = document.querySelector('#game-scene').contentWindow.__kartRenderQaApp;
      const card = game?.presenter.currentRaceStage?.ui?.result?.values;
      return game?.session.lifecycle.phase === 4 && game.session.lifecycle.finishElapsedMs === duration &&
        card?.elapsedMs === duration && card.crashCount === crashes;
    }, { duration: record.durationMs, crashes: record.crashes }, { timeout: 15_000 });
    if (process.env.PPKDC_ACCELERATE_PLAYBACK !== '1') assert.ok(playbackWallTime > record.durationMs - 1500);
    assert.deepEqual(errors, []);
    console.log(id, JSON.stringify(result), 'native TimeAttackStage, HUD and result',
      'replay seconds', (playbackWallTime / 1000).toFixed(1));
    if (process.env.PPKDC_NATIVE_TRACE_ASSETS === '1') console.log('Native assets:', [...nativeAssets].sort().join(', '));
    await page.locator('#stop-3d').click();
    assert.equal(await page.locator('#live-theater').isVisible(), false);
  }
} finally {
  await browser?.close();
  if (server.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
}
