import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { configureTrainingPython, createEnvironmentSetup, projectPython } from '../web-sim/environment-setup.mjs';

const root = resolve('.');
const report = (...missing) => ({ readiness: { missing } });

test('Python 配置只修复缺失的项目解释器，保留已就绪的 CUDA 或自定义解释器', async () => {
  const calls = [];
  const context = { log() {}, prepare: async component => { calls.push(component); } };
  await configureTrainingPython(root, 'custom.exe', report(), context);
  await assert.rejects(configureTrainingPython(root, 'custom.exe', report('Python 与 PPO'), context), /自定义 Python/);
  assert.deepEqual(calls, []);
  await configureTrainingPython(root, projectPython(root), report('Python 与 PPO'), context);
  assert.deepEqual(calls, ['python']);
});

test('同一项目只允许一项配置，失败保留日志且可重试', { skip: process.platform !== 'win32' }, async () => {
  const setup = createEnvironmentSetup(root);
  const other = createEnvironmentSetup(root);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const working = setup.start(async ({ log }) => {
    log('开始');
    entered.resolve();
    await release.promise;
    throw new Error('下载失败');
  });
  try {
    await Promise.race([entered.promise, delay(2000, null, { ref: false })]);
    assert.equal(setup.status.running, true, setup.status.log);
    assert.throws(() => setup.start(() => {}), { statusCode: 409 });
    await other.start(() => { assert.fail('第二个服务不应取得配置锁'); });
    assert.match(other.status.log, /另一页面/);
  } finally { release.resolve(); await working; }
  assert.equal(setup.status.running, false);
  assert.equal(setup.status.exitCode, 1);
  assert.match(setup.status.log, /开始[\s\S]*下载失败/);
  await other.start(({ log }) => log('重试成功'));
  assert.equal(other.status.exitCode, 0);
  assert.match(other.status.log, /重试成功/);
});

test('配置执行固定的 Windows 项目脚本，支持带空格的目录并保留错误输出', { skip: process.platform !== 'win32' }, async () => {
  await mkdir(resolve('.runtime'), { recursive: true });
  const area = await mkdtemp(resolve('.runtime', 'setup runner '));
  const scripts = join(area, 'tools');
  await mkdir(scripts);
  await writeFile(join(scripts, 'prepare-web.ps1'), "param([switch]$AllAssets)\nWrite-Output (\"web AllAssets=$AllAssets\")\n");
  await writeFile(join(scripts, 'prepare-training.ps1'), "param([string]$Python)\nWrite-Output 'python started'\nexit 7\n");
  const setup = createEnvironmentSetup(area);
  await setup.start(async ({ prepare }) => {
    await prepare('web');
    await prepare('python');
  });
  assert.equal(setup.status.exitCode, 1);
  assert.match(setup.status.log, /web AllAssets=False[\s\S]*python started[\s\S]*prepare-training\.ps1.*7/);
  await setup.start(({ prepare }) => prepare('assets'));
  assert.equal(setup.status.exitCode, 0);
  assert.match(setup.status.log, /web AllAssets=True/);
});
