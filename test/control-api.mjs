import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';

if (process.env.PPKDC_TEST_TRAINING !== '1') {
  console.log('训练冒烟需要显式设置 PPKDC_TEST_TRAINING=1。');
  process.exit(0);
}

const port = Number(process.env.PPKDC_CONTROL_TEST_PORT ?? 8793);
const base = 'http://127.0.0.1:' + port;
const area = await mkdtemp(join('.runtime', 'control-test-'));
const fake = createServer(async (request, response) => {
  for await (const _chunk of request) {
    // Drain the provider request before returning the delayed fixture.
  }
  await setTimeout(request.url === '/a' ? 3000 : 10);
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
    learningRate: request.url === '/a' ? 0.0004 : 0.00025,
    hypothesis: '检查较小学习率的完赛影响', evidence: '资格评估优先比较碰撞和完赛率',
  }) } }] }));
});
fake.listen(0, '127.0.0.1');
await once(fake, 'listening');
const fixture = 'http://127.0.0.1:' + fake.address().port;
await writeFile(join(area, 'providers.json'), JSON.stringify([
  { id: 'api-a', model: 'fixture-a', endpoint: fixture + '/a' },
  { id: 'api-b', model: 'fixture-b', endpoint: fixture + '/b' },
]));

let child;
async function start() {
  child = spawn(process.execPath, ['web-sim/server.mjs'], {
    env: { ...process.env, PPKDC_PORT: String(port), PPKDC_TUNING_DIR: area }, windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = await Promise.race([once(lines, 'line'), once(child, 'exit')]);
    assert.match(String(ready[0]), new RegExp(String(port)));
  } finally {
    lines.close();
  }
}

async function stop() {
  const process = child;
  child = undefined;
  if (process?.exitCode === null && !process.signalCode) {
    const exited = once(process, 'exit');
    process.kill();
    await exited;
  }
}

async function request(path, values) {
  const response = await fetch(base + path, values === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values),
  });
  const result = await response.json();
  assert.ok(response.ok, result.error);
  return result;
}

async function waitFor(check, timeout = 90_000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await setTimeout(250);
  } while (Date.now() < end);
  assert.fail('Control API did not reach requested state.');
}

const task = async name => (await request('/api/status')).jobs.find(job => job.name === name);

try {
  await start();
  const lesson = await request('/api/environment');
  assert.ok(lesson.checks.every(check => check.ready !== false), JSON.stringify(lesson.checks));
  const created = await request('/api/training', {
    steps: 2048, seed: 23, learningRate: 0.0003, cores: 1, resume: '',
  });
  await waitFor(async () => {
    const job = await task(created.name);
    return job?.progress >= 256 && job.status === 'running';
  });
  await request('/api/training/' + created.name + '/pause', {});
  const paused = await waitFor(async () => {
    const job = await task(created.name);
    return job?.status === 'paused' && job;
  });
  assert.ok(paused.recoverable && paused.progress < 2048);
  await stop();
  await start();
  assert.equal((await task(created.name)).progress, paused.progress);
  await waitFor(async () => {
    const response = await fetch(base + '/api/training/' + created.name + '/resume', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"learningRate":0.0002}',
    });
    return response.status === 202 || response.status !== 409 && assert.fail(await response.text());
  });
  const completed = await waitFor(async () => {
    const job = await task(created.name);
    if (job?.status === 'failed') assert.fail(job.error);
    return job?.status === 'complete' && job;
  });
  assert.equal(completed.progress, 2048);
  assert.equal(completed.changes.at(-1).learningRate, 0.0002);
  console.log('网页 API 暂停、重启控制服务后续训及学习率变更通过。');

  await request('/api/tuning/provider', { id: 'api-a' });
  const old = request('/api/tuning/suggest', { steps: 256 });
  await waitFor(async () => (await request('/api/tuning')).requesting);
  await request('/api/tuning/provider', { id: 'api-b' });
  const proposed = (await request('/api/tuning/suggest', { steps: 256 })).proposal;
  assert.deepEqual(await old, { discarded: true });
  assert.equal(proposed.provider, 'api-b');
  await request('/api/tuning/approve', { id: proposed.id });
  const pair = await waitFor(async () => {
    const tuner = await request('/api/tuning');
    return tuner.pairs.find(pair => pair.proposal.id === proposed.id && pair.done);
  }, 240_000);
  assert.equal(pair.failure, undefined);
  const control = await task(pair.control);
  const candidate = await task(pair.candidate);
  assert.equal(control.status, 'complete');
  assert.equal(candidate.status, 'complete');
  for (const key of ['steps', 'seed', 'resume', 'qualification']) assert.equal(control[key], candidate[key]);
  assert.notEqual(control.learningRate, candidate.learningRate);
  console.log('两个替换提供方的迟到结果隔离通过，真实 PPO 对照实验完成。');

  const pkg = await request('/api/migration/export', {});
  const response = await fetch(base + pkg.url);
  assert.equal(response.status, 200);
  const blob = await response.blob();
  const preview = await fetch(base + '/api/migration/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: blob,
  });
  const result = await preview.json();
  assert.ok(preview.ok, result.error);
  assert.equal(result.files, pkg.files);
  console.log('网页环境检测、迁移包导出和导入预检通过。');
} finally {
  await stop();
  fake.close();
}
