import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateTraining, trainingMemory } from '../web-sim/local-training-resources.mjs';
import { trainingJobs } from '../web-sim/jobs.mjs';

const mib = 1024 ** 2;
const task = { cores: 1, device: 'cpu', settings: { environments: 4 } };
const resources = { cpus: 8, total: 16 * 1024 * mib, free: 8 * 1024 * mib };
const first = allocateTraining(task, [], 4, resources).allocation;
assert.deepEqual(first.cpuSlots, [0]);
assert.equal(first.memory, trainingMemory(task));
assert.deepEqual(allocateTraining(task, [{ ...task, allocation: first }], 4, resources).allocation.cpuSlots, [1]);
assert.match(allocateTraining(task, [], 4, { ...resources, free: 1024 * mib }).wait, /内存/);
assert.match(allocateTraining(task, Array(4).fill({ allocation: first }), 4, resources).wait, /训练槽/);
assert.match(allocateTraining({ ...task, device: 'cuda' }, [{ device: 'cuda', allocation: first }], 4, resources).wait, /CUDA/);
assert.match(allocateTraining({ ...task, trainingThreads: 2 }, [], 4, { ...resources, cpus: 2 }).wait, /CPU/);
if (process.argv.includes('--resources-only')) {
  console.log('CPU, memory, slot and CUDA allocation checks passed.');
  process.exit(0);
}

const area = await mkdtemp(resolve('.runtime', 'local-concurrency-'));
const state = join(area, 'jobs');
const runs = join(area, 'runs');
const port = process.env.PPKDC_LOCAL_CONCURRENCY_TEST_PORT ?? '8977';
const origin = 'http://127.0.0.1:' + port;
const browserPath = process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const playwrightPath = process.env.PPKDC_PLAYWRIGHT_ROOT ?? resolve('.runtime/ui-test-deps/node_modules/playwright-core');
let server;
let browser;

async function startServer() {
  server = spawn(process.execPath, ['web-sim/server.mjs'], {
    env: { ...process.env, PPKDC_PORT: port, PPKDC_STATE_DIR: state, PPKDC_RUNS_DIR: runs,
      PPKDC_TUNING_DIR: join(area, 'tuning'), PPKDC_ENABLE_LAN_WORKERS: '0' },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
}

async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode) return;
  const exited = once(server, 'exit');
  server.kill();
  await exited;
}

async function api(path, payload, expected = 200) {
  const response = await fetch(origin + path, payload === undefined ? {} : {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    const status = await api('/api/status');
    const result = predicate(status);
    if (result) return result;
    await delay(350);
  }
  const { scheduler, jobs } = await api('/api/status');
  assert.fail(message + ': ' + JSON.stringify({ scheduler, jobs: jobs.map(job => [job.name, job.status, job.error]) }));
}

const taskCard = (page, id) => page.locator('#current-job-cards [data-job="' + id + '"]');
const events = async id => (await readFile(join(state, id + '.log'), 'utf8')).trim().split(/\r?\n/).flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
});

async function benchmark() {
  await startServer();
  await waitFor(({ readiness }) => readiness.ready, 'Training runtime is unavailable');
  const result = { cpu: cpus()[0]?.model, platform: process.platform, node: process.version,
    trainingSeconds: 18, seed: 17, environments: 4, trials: [] };
  for (const count of [1, 2, 4]) {
    await api('/api/training/slots', { slots: count });
    const start = performance.now();
    const ids = [];
    for (let task = 0; task < count; task++) {
      const { name } = await api('/api/training', {
        seed: result.seed, learningRate: 0.0003, trainingHours: result.trainingSeconds / 3600,
        settings: { environments: result.environments },
      }, 202);
      ids.push(name);
    }
    let memoryPeak = 0;
    const latencies = [];
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const sent = performance.now();
      const { jobs } = await api('/api/status');
      latencies.push(performance.now() - sent);
      const cohort = jobs.filter(job => ids.includes(job.name));
      memoryPeak = Math.max(memoryPeak, cohort.filter(job => job.slotOccupied)
        .reduce((total, job) => total + (job.residentBytes ?? 0), 0));
      assert.ok(!cohort.some(job => job.status === 'failed'), cohort.map(job => job.error).join('\n'));
      if (cohort.every(job => job.status === 'complete' && !job.slotOccupied)) break;
      await delay(350);
    }
    const elapsed = (performance.now() - start) / 1000;
    const tasks = await Promise.all(ids.map(async id => {
      const log = await events(id);
      const { latest } = JSON.parse(await readFile(join(runs, id, 'publication.json'), 'utf8'));
      const report = JSON.parse(await readFile(join(runs, id, 'generations', latest, 'evaluation.json'), 'utf8'));
      const updates = log.filter(row => row.event === 'update');
      assert.ok(log.some(row => row.event === 'complete'));
      const decisions = updates.reduce((sum, row) => sum + row.samples, 0);
      const sampleSeconds = updates.reduce((sum, row) => sum + row.samplingSeconds, 0);
      return { id, decisions, sampleSeconds, decisionsPerSecond: decisions / sampleSeconds,
        evaluationSeconds: report.metrics.evaluationSeconds };
    }));
    latencies.sort((a, b) => a - b);
    const trial = { count, tasks, wallSeconds: elapsed, memoryPeak, statusP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
      combinedDecisionsPerSecond: tasks.reduce((sum, row) => sum + row.decisions, 0) / elapsed };
    result.trials.push(trial);
    await writeFile(join(area, 'benchmark.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(trial));
  }
}

if (process.argv.includes('--benchmark')) {
  try { await benchmark(); }
  finally { await stopServer(); }
  console.log('Evidence:', join(area, 'benchmark.json'));
  process.exit(0);
}

try {
  await startServer();
  assert.equal((await api('/api/status')).scheduler.slots, 1);
  const broken = trainingJobs(process.cwd(), join(area, 'missing-python.exe'), join(area, 'failed-start'), join(area, 'failed-runs'));
  const failedLaunch = broken.start({ seed: 17, learningRate: 0.0003, targetRaces: 1 });
  for (let attempt = 0; attempt < 30 && broken.scheduler().occupied; attempt++) await delay(50);
  assert.equal(broken.list().find(job => job.name === failedLaunch.name).status, 'failed');
  assert.equal(broken.scheduler().occupied, 0);
  let page;
  const pageErrors = [];
  async function openPage(hash) {
    await page?.close();
    page = await browser.newPage();
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(origin + '/web/#' + hash, { waitUntil: 'domcontentloaded' });
  }
  if (process.argv.includes('--api')) {
    await waitFor(({ readiness }) => readiness.ready, 'Training runtime is unavailable');
    await api('/api/training/slots', { slots: 4 });
  } else {
    const { chromium } = createRequire(import.meta.url)(playwrightPath);
    browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--disable-background-networking'] });
    await openPage('settings');
    await page.locator('#training-slots-form button:enabled').waitFor({ timeout: 60_000 });
    await page.locator('#training-slots').selectOption('4');
    await page.locator('#training-slots-form button').click();
    await page.locator('#training-slots-status').filter({ hasText: '已保存' }).waitFor();
  }
  const ids = [];
  for (let index = 0; index < 5; index++) {
    if (!page) {
      const { name } = await api('/api/training', { seed: 17, learningRate: 0.0003, trainingHours: 1,
        modelLabel: '并发实测 ' + (index + 1), settings: task.settings }, 202);
      ids.push(name);
      continue;
    }
    await openPage('training-manual');
    await page.locator('#training [type=submit]:enabled').waitFor({ timeout: 60_000 });
    await page.locator('#training-model-name').fill('并发实测 ' + (index + 1));
    await page.locator('#budget-unit').selectOption('hours');
    await page.locator('[name=environments]').fill('4');
    const dispatch = page.waitForResponse(response => response.url().endsWith('/api/training') && response.request().method() === 'POST');
    await page.locator('#training [type=submit]').click();
    const response = await dispatch;
    assert.equal(response.status(), 202, await response.text());
    ids.push((await response.json()).name);
    await taskCard(page, ids.at(-1)).waitFor();
  }
  const live = await waitFor(({ jobs, scheduler }) => {
    const active = ids.slice(0, 4).map(name => jobs.find(job => job.name === name));
    return scheduler.occupied === 4 && scheduler.queue[0]?.name === ids[4] &&
      active.every(job => job?.progress > 0) && active;
  }, 'Four training jobs did not progress with the fifth queued');
  assert.equal(new Set(live.flatMap(job => job.allocation.cpuSlots)).size, 4);
  if (process.platform === 'win32') {
    for (const job of live) {
      const { trainerPid, workerPid } = (await events(job.name)).find(event => event.event === 'start');
      assert.ok(Number.isInteger(trainerPid) && Number.isInteger(workerPid));
      const masks = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        '(' + trainerPid + ',' + workerPid + ') | ForEach-Object { (Get-Process -Id $_).ProcessorAffinity.ToInt64() }'],
      { encoding: 'utf8', windowsHide: true }).trim().split(/\s+/).map(Number);
      assert.deepEqual(masks, Array(2).fill(2 ** job.allocation.cpuSlots[0]));
    }
  }
  if (page) {
    await page.locator('#current-count').filter({ hasText: '本机运行 4/4 · 排队 1' }).waitFor();
    await taskCard(page, ids[4]).getByText('队列第 1 项 · 等待空闲训练槽').waitFor();
  }

  await stopServer();
  await startServer();
  await waitFor(({ scheduler, jobs }) => scheduler.slots === 4 && scheduler.queue[0]?.name === ids[4] &&
    live.every(old => jobs.find(job => job.name === old.name)?.pid === old.pid), 'Restart changed queue or process IDs');

  if (page) {
    await openPage('training-current');
    await taskCard(page, ids[0]).getByRole('button', { name: '封存后停止' }).click({ timeout: 60_000 });
  } else await api('/api/training/' + ids[0] + '/pause', {}, 202);
  const after = await waitFor(({ jobs }) => {
    const stopped = jobs.find(job => job.name === ids[0]);
    const replacement = jobs.find(job => job.name === ids[4]);
    return stopped?.status === 'paused' && stopped.recoverable && !stopped.slotOccupied &&
      replacement?.progress > 0 && jobs;
  }, 'Fifth training job did not replace the sealed job');
  for (const old of live.slice(1)) {
    const current = after.find(job => job.name === old.name);
    assert.equal(current.pid, old.pid);
    assert.ok(current.progress > old.progress);
  }
  const resume = await api('/api/training/' + ids[0] + '/resume', { fromBest: true, trainingHours: 1 }, 202);
  assert.equal(resume.waiting, true);
  await api('/api/training', { modelId: resume.modelId, seed: 17, learningRate: 0.0003, trainingHours: 1 }, 409);
  await waitFor(({ scheduler }) => scheduler.queue[0]?.name === resume.name, 'Resume did not enter queue');
  if (page) await taskCard(page, resume.name).getByRole('button', { name: '取消排队' }).click();
  else await api('/api/training/' + resume.name + '/cancel', {}, 202);
  await waitFor(({ jobs }) => jobs.some(job => job.name === resume.name && job.status === 'cancelled'), 'Cancel did not persist');
  assert.deepEqual(pageErrors, []);
  console.log((page ? 'Browser' : 'HTTP API') +
    ' dispatched 5 jobs; 4 trained concurrently, restart kept PIDs and queue, pause backfilled, queued resume cancelled.');

  const extra = await api('/api/training', { seed: 17, learningRate: 0.0003, trainingHours: 1, settings: task.settings }, 202);
  assert.equal(extra.waiting, true);
  await stopServer();
  const interruptedPath = join(state, extra.name + '.json');
  const pending = JSON.parse(await readFile(interruptedPath, 'utf8'));
  await writeFile(interruptedPath, JSON.stringify({ ...pending, queued: false,
    pendingHistory: undefined, dispatch: { id: 'interrupted-start', time: Date.now() - 61_000, history: pending.pendingHistory } }));
  await startServer();
  await waitFor(({ scheduler }) => scheduler.queue[0]?.name === extra.name, 'Unclaimed dispatch did not re-enter the queue');
  const exiting = after.find(job => job.name === ids[1]);
  const trainer = (await events(exiting.name)).find(event => event.event === 'start').trainerPid;
  process.kill(trainer);
  await waitFor(({ jobs }) => jobs.some(job => job.name === exiting.name && job.status === 'failed' && !job.slotOccupied) &&
    jobs.some(job => job.name === extra.name && job.progress > 0), 'Failure did not release slot');
  await api('/api/training/slots', { slots: 1 });
  assert.equal((await api('/api/status')).scheduler.occupied, 4);
  console.log('Spawn failure released its slot, an unclaimed dispatch returned to the queue after restart, and terminating a trainer backfilled.');
  console.log('Reducing the limit retained active tasks.');
} finally {
  await browser?.close();
  if (server && server.exitCode === null && !server.signalCode) {
    try {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const { jobs, scheduler } = await api('/api/status');
        if (!scheduler.occupied && !scheduler.queue.length) break;
        for (const job of jobs) {
          const action = job.queued ? 'cancel' : ['running', 'evaluating'].includes(job.status) ? 'pause' : null;
          if (action) await api('/api/training/' + job.name + '/' + action, {}, 202).catch(() => {});
        }
        await delay(500);
      }
    } finally {
      await stopServer();
    }
  }
  console.log('Evidence:', area, cpus()[0]?.model);
}
