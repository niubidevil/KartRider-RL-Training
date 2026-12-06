import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const runtime = resolve('.runtime');
const reference = join('参考资料', 'KartSim-main.zip');
const directory = await mkdtemp(join(runtime, 'setup-smoke-'));
const cleanName = relative(runtime, directory);
assert.ok(!isAbsolute(cleanName) && /^setup-smoke-[a-z0-9]+$/i.test(cleanName));
const setupPort = Number(process.env.PPKDC_TEST_SETUP_PORT ?? 8878);
const pythonBase = process.env.PPKDC_TEST_SETUP_PYTHON_BASE;
const integrationPython = process.env.PPKDC_TEST_INTEGRATION_PYTHON;
const oldArchive = process.env.PPKDC_TEST_OLD_ARCHIVE;
const defaultArchive = process.env.PPKDC_TEST_DEFAULT_ARCHIVE;
const { kartsim } = JSON.parse(await readFile('tools/downloads.json', 'utf8'));
const system = join(process.env.SystemRoot, 'System32');
const other = createServer((_, response) => {
  response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
});
let launcher;
try {
  await mkdir(join(directory, '.runtime'));
  await mkdir(join(directory, '参考资料'));
  await Promise.all([
    ...['tools', 'training', 'web', 'web-sim', ...(integrationPython ? ['test'] : [])].map(folder => cp(folder, join(directory, folder), {
      recursive: true, filter: path => !/[\\/](node_modules|__pycache__)$/i.test(path),
    })),
    cp(join(runtime, 'node'), join(directory, '.runtime', 'node'), { recursive: true }),
    ...(existsSync(reference) ? [cp(reference, join(directory, reference))] : []),
    ...(pythonBase && existsSync(join(runtime, 'pip-cache'))
      ? [cp(join(runtime, 'pip-cache'), join(directory, '.runtime', 'pip-cache'), { recursive: true })] : []),
    ...(existsSync(join(runtime, 'npm-cache'))
      ? [cp(join(runtime, 'npm-cache'), join(directory, '.runtime', 'npm-cache'), { recursive: true })] : []),
  ]);
  if (defaultArchive) {
    const cache = join(directory, '.runtime/downloads');
    await mkdir(cache);
    await copyFile(defaultArchive, join(cache, 'KartSim-' + kartsim.defaultCommit + '.zip'));
  }
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const env = { ...process.env, PATH: [system, join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    PPKDC_SETUP_PORT: String(setupPort), PPKDC_PORT: String(other.address().port),
    PPKDC_SETUP_PYTHON: pythonBase ?? join(runtime, 'python/Scripts/python.exe') };
  delete env.PPKDC_PYTHON;
  delete env.PPKDC_STATE_DIR;
  delete env.PPKDC_TUNING_DIR;
  delete env.PPKDC_WORKER_TOKEN;
  launcher = spawn(join(system, 'cmd.exe'), ['/d', '/c', 'tools\\start-dashboard.cmd', 'setup'], {
    cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const output = await Promise.race([once(launcher.stdout, 'data'), once(launcher, 'exit').then(() => [])]);
  assert.match(String(output[0]), new RegExp(`127\\.0\\.0\\.1:${setupPort}`));
  const visit = (path, post) => fetch('http://127.0.0.1:' + setupPort + path, post && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const check = async () => (await (await visit('/api/doctor')).json()).checks;
  async function prepare(component) {
    assert.equal((await visit('/api/repair/' + component, true)).status, 202);
    let repair;
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      repair = (await (await visit('/api/repair')).json()).repair;
      if (!repair.running) break;
      await setTimeout(750);
    }
    assert.equal(repair?.exitCode, 0, repair?.log);
  }
  const before = await check();
  assert.match(before.find(row => row.name === 'Node.js').detail, /^v24\.22\.3$/);
  for (const name of ['KartSim 游戏端', '仿真与推理依赖', 'Python 与 PPO', '训练台端口']) {
    assert.equal(before.find(row => row.name === name).ready, false, name);
  }
  await prepare('web');
  const after = await check();
  for (const name of ['KartSim 游戏端', '仿真与推理依赖']) assert.equal(after.find(row => row.name === name).ready, true, name);
  assert.equal(after.find(row => row.name === 'Python 与 PPO').ready, false);
  assert.match((await (await visit('/api/repair/start', true)).json()).error, /端口.*占用/);
  await new Promise(resolve => other.close(resolve));
  assert.equal((await check()).find(row => row.name === '训练台端口').ready, true);
  if (pythonBase) {
    await prepare('python');
    assert.equal((await check()).find(row => row.name === 'Python 与 PPO').ready, true);
  }
  const hold = join(directory, '.runtime', 'migration-hold');
  await writeFile(hold, '');
  const launch = await visit('/api/repair/start', true);
  assert.equal(launch.status, 202);
  const trainer = new URL((await launch.json()).trainer).origin;
  let report;
  for (let attempt = 0; attempt < 40 && !report; attempt += 1) {
    report = await fetch(trainer + '/api/status').then(response => response.ok ? response.json() : null, () => null);
    if (!report) await setTimeout(250);
  }
  assert.deepEqual(report?.jobs, []);
  assert.equal(report.migrationHeld, true);
  const post = path => fetch(trainer + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const blocked = await post('/api/training');
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /恢复目录的调度已暂停/);
  assert.deepEqual(await (await post('/api/migration/activate')).json(), { migrationHeld: false });
  assert.equal(existsSync(hold), false);
  assert.equal((await fetch(trainer + '/api/track/container')).headers.get('content-length'), '1329408');
  const game = join(directory, '.runtime/game-versions', kartsim.defaultCommit);
  const installed = join(game, 'mirror/p3553');
  const source = join(runtime, 'KartSim-main/mirror/p3553');
  const catalogBefore = await fetch(trainer + '/api/catalog').then(response => response.json());
  const originalChoices = catalogBefore.tracks.filter(row => !row.reason);
  assert.ok(originalChoices.some(row => row.id === 'village_R01'));
  assert.ok(originalChoices.every(row => row.folder === 'village_R01'));
  const assets = await fetch(trainer + '/api/resources?type=tracks').then(response => response.json());
  const practice = assets.find(row => row.id === 'village_I01');
  const upload = (name, body) => fetch(trainer + '/api/resources/container?name=' + encodeURIComponent(name),
    { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body, duplex: 'half' });
  assert.equal((await upload('track_village_I01.rho', Buffer.alloc(256))).status, 400);
  assert.equal(existsSync(join(installed, 'track_village_I01.rho')), false);
  for (const name of practice.files) {
    const result = await upload(name, createReadStream(join(source, name)));
    assert.equal(result.status, 201, result.ok ? undefined : await result.text());
  }
  const edit = (action, id, type = 'tracks') => fetch(trainer + '/api/resources/' + type + '/' + action, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
  assert.match((await fetch(trainer + '/api/catalog').then(response => response.json())).tracks
    .find(row => row.id === practice.id).reason, /验证启用/);
  const enabled = await edit('enable', practice.id);
  assert.equal(enabled.status, 200, enabled.ok ? undefined : await enabled.text());
  let freed = 0;
  for (const row of originalChoices) {
    const removed = await edit('disable', row.id);
    assert.equal(removed.status, 200, removed.ok ? undefined : await removed.text());
    freed += (await removed.json()).freed;
  }
  assert.equal(freed, 1329408);
  assert.equal(existsSync(join(installed, 'track_village_R01.rho')), false);
  for (const name of practice.files) assert.ok(existsSync(join(installed, name)), name);
  assert.equal((await fetch(trainer + '/api/track/model?track=village_I01')).status, 200);
  const vehicles = await fetch(trainer + '/api/resources?type=vehicles').then(response => response.json());
  const selectedKart = vehicles.find(row => row.id === 373);
  for (const name of selectedKart.files) assert.equal((await upload(name, createReadStream(join(source, name)))).status, 201);
  const readyKart = await edit('enable', 373, 'vehicles');
  assert.equal(readyKart.status, 200, readyKart.ok ? undefined : await readyKart.text());
  const secondKart = vehicles.find(row => row.id !== 373 && row.files.length && row.files.every(name => selectedKart.files.includes(name)));
  await edit('enable', secondKart.id, 'vehicles').then(async response => assert.equal(response.status, 200, await response.text()));
  assert.equal((await (await edit('disable', 373, 'vehicles')).json()).freed, 0);
  for (const name of selectedKart.files) assert.ok(existsSync(join(installed, name)), name);
  await edit('disable', secondKart.id, 'vehicles').then(async response => assert.equal(response.status, 200, await response.text()));
  for (const name of selectedKart.files) assert.equal(existsSync(join(installed, name)), false, name);
  const practiceChoices = (await fetch(trainer + '/api/catalog').then(response => response.json())).tracks.filter(row => !row.reason);
  for (const row of practiceChoices) {
    await edit('disable', row.id).then(async response => assert.equal(response.status, 200, await response.text()));
  }
  for (const name of practice.files) assert.equal(existsSync(join(installed, name)), false, name);
  assert.match(await readFile(join(game, 'ppkdc-assets/registry.json'), 'utf8'), /village_I01/);
  if (integrationPython) {
    const node = join(directory, '.runtime/node/node.exe');
    const exec = promisify(execFile);
    const integrationEnv = { ...process.env, PPKDC_PYTHON: integrationPython, PPKDC_TEST_PORT: '8908',
      PPKDC_VERSION_TEST_PORT: '8909', PPKDC_LIVE_TEST_PORT: '8910', PPKDC_LIVE_TEST_TRACKS: 'village_F01',
      PPKDC_TEST_CUSTOM_ASSETS: '1', PPKDC_TEST_NATIVE_MISSING_ASSET: '1', PATH: join(directory, '.runtime/node') + ';' + process.env.PATH };
    const invoke = (program, args) => exec(program, args, { cwd: directory, env: integrationEnv, windowsHide: true,
      timeout: 420_000, maxBuffer: 128 * 1024 }).catch(error => {
      const output = [error.stdout?.trim(), error.stderr?.trim()].filter(Boolean).join('\n');
      throw new Error(output || error.message, { cause: error });
    });
    const neededTracks = assets.filter(row => ['village_R01', 'village_F01'].includes(row.id));
    const neededFiles = new Set(neededTracks.flatMap(row => row.files).concat(selectedKart.files));
    // The original race stage loads shared KartSim UI, audio and rider data as well.
    for (const name of JSON.parse(await readFile(join(directory, 'test/native-stage-assets.json'), 'utf8'))) neededFiles.add(name);
    for (const name of neededFiles) {
      const result = await upload(name, createReadStream(join(source, name)));
      assert.equal(result.status, 201, result.ok ? undefined : await result.text());
    }
    for (const row of neededTracks) await edit('enable', row.id).then(async response => assert.equal(response.status, 200, await response.text()));
    await edit('enable', 373, 'vehicles').then(async response => assert.equal(response.status, 200, await response.text()));
    if (oldArchive) {
      const old = integrationEnv.PPKDC_TEST_OLD_REVISION ?? '7ce5250e1653f60748a7ea70b686b373db5b4a84';
      integrationEnv.PPKDC_TEST_OLD_REVISION = old;
      await invoke(integrationPython, ['tools/install-game-version.py', old, oldArchive]);
      console.log((await invoke(node, ['test/game-versions.mjs'])).stdout.trim());
    }
    console.log((await invoke(node, ['test/refactor-control.mjs'])).stdout.trim());
    console.log((await invoke(node, ['test/live-game.mjs'])).stdout.trim());
  }
  console.log('Portable Node booted a clean workspace, handled port conflicts and repaired web dependencies.' +
    (pythonBase ? ' Python/PPO was installed and passed the CPU probe.' : ' Web service started without a local PPO environment.'));
} finally {
  if (other.listening) await new Promise(resolve => other.close(resolve));
  if (launcher?.exitCode === null && launcher.pid) {
    const exited = once(launcher, 'close');
    await promisify(execFile)(join(system, 'taskkill.exe'), ['/PID', String(launcher.pid), '/T', '/F'], { windowsHide: true });
    await exited;
  }
  await rm(directory, { recursive: true, maxRetries: 5, retryDelay: 150 });
}
