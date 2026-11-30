import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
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
const system = join(process.env.SystemRoot, 'System32');
const other = createServer((_, response) => {
  response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
});
let launcher;
try {
  await mkdir(join(directory, '.runtime'));
  await mkdir(join(directory, '参考资料'));
  await Promise.all([
    ...['tools', 'web', 'web-sim'].map(folder => cp(folder, join(directory, folder), {
      recursive: true, filter: path => !/[\\/](node_modules|__pycache__)$/i.test(path),
    })),
    cp(join(runtime, 'node'), join(directory, '.runtime', 'node'), { recursive: true }),
    ...(existsSync(reference) ? [cp(reference, join(directory, reference))] : []),
    ...(pythonBase && existsSync(join(runtime, 'pip-cache'))
      ? [cp(join(runtime, 'pip-cache'), join(directory, '.runtime', 'pip-cache'), { recursive: true })] : []),
  ]);
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const env = { ...process.env, PATH: [system, join(system, 'WindowsPowerShell', 'v1.0')].join(';'),
    PPKDC_SETUP_PORT: String(setupPort), PPKDC_PORT: String(other.address().port),
    PPKDC_SETUP_PYTHON: pythonBase ?? join(directory, 'no-python.exe') };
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
  for (const name of ['KartSim 赛道', '仿真与推理依赖', 'Python 与 PPO', '训练台端口']) {
    assert.equal(before.find(row => row.name === name).ready, false, name);
  }
  await prepare('web');
  const after = await check();
  for (const name of ['KartSim 赛道', '仿真与推理依赖']) assert.equal(after.find(row => row.name === name).ready, true, name);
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
  console.log('Portable Node booted a clean workspace, handled port conflicts and repaired web dependencies.' +
    (pythonBase ? ' Python/PPO was installed and passed the CPU probe.' : ' Web service started without Python.'));
} finally {
  if (other.listening) await new Promise(resolve => other.close(resolve));
  if (launcher?.exitCode === null && launcher.pid) {
    const exited = once(launcher, 'close');
    await promisify(execFile)(join(system, 'taskkill.exe'), ['/PID', String(launcher.pid), '/T', '/F'], { windowsHide: true });
    await exited;
  }
  await rm(directory, { recursive: true, maxRetries: 5, retryDelay: 150 });
}
