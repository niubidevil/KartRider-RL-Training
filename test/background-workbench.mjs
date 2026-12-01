import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const area = resolve(await mkdtemp(join('.runtime', 'background-workbench-')));
const jobs = join(area, 'jobs');
const runs = join(area, 'runs');
const port = process.env.PPKDC_BACKGROUND_PORT ?? '8935';
const origin = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: port, PPKDC_STATE_DIR: jobs, PPKDC_RUNS_DIR: runs, PPKDC_TUNING_DIR: join(area, 'tuning') },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
let browser;
let first;
let inputRequests = 0;

async function status() {
  const result = await fetch(origin + '/api/status', { signal: AbortSignal.timeout(5000) });
  assert.equal(result.status, 200);
  return (await result.json()).jobs;
}

async function until(check, timeout = 180_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const tasks = await status();
    assert.ok(!tasks.some(task => task.status === 'failed'), tasks.find(task => task.status === 'failed')?.error);
    const match = await check(tasks);
    if (match) return match;
    await setTimeout(250);
  }
  assert.fail('The background trial did not reach the expected condition.');
}

async function open() {
  browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--disable-background-networking'],
  });
  const page = await browser.newPage();
  page.on('request', request => { if (request.url().endsWith('/api/live/client')) ++inputRequests; });
  return page;
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  const page = await open();
  await page.goto(origin + '/web/#training-current');
  const dispatched = await fetch(origin + '/api/training', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ automatic: true, steps: 64, seed: 17, seeds: [17, 23], learningRate: 0.0003, cores: 1,
      settings: { nSteps: 64, batchSize: 32, nEpochs: 1, environments: 4, wallBudgetSeconds: 18, stallSeconds: 1 } }) });
  assert.equal(dispatched.status, 202, dispatched.ok ? undefined : await dispatched.text());
  first = (await dispatched.json()).name;
  await page.locator('#current-job-cards [data-job="' + first + '"]').waitFor();
  const processes = await until(async tasks => {
    const task = tasks.find(job => job.name === first);
    if (!task || !['running', 'evaluating'].includes(task.status) || !task.pid) return null;
    const log = await readFile(join(jobs, first + '.log'), 'utf8');
    const worker = log.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } })
      .findLast(event => event?.workerPid);
    if (!worker) return null;
    const ids = [worker.trainerPid, worker.workerPid];
    assert.ok(ids.every(Number.isSafeInteger));
    try {
      return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-Process -Id ' + ids.join(',') +
        ' | ForEach-Object { @{pid=$_.Id; priority=[string]$_.PriorityClass; affinity=$_.ProcessorAffinity.ToInt64()} } | ConvertTo-Json -Compress'],
      { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch { return null; }
  });
  assert.equal(processes.length, 2);
  for (const process of processes) {
    assert.equal(process.priority, 'BelowNormal');
    const mask = BigInt(process.affinity);
    assert.ok(mask > 0 && (mask & (mask - 1n)) === 0n);
  }
  const closed = Date.now();
  await browser.close();
  browser = undefined;
  const settled = await until(tasks => tasks.length === 2 &&
    tasks.every(task => task.status === 'paused' && task.stopReason === 'time-budget') ? tasks : null);
  const closedSeconds = (Date.now() - closed) / 1000;
  assert.ok(settled.every(task => task.completedSegments >= 1 && task.recoverable));
  const later = await open();
  await later.goto(origin + '/web/#training-history');
  const finishedRow = later.locator('#history-list tr[data-job="' + first + '"]');
  await finishedRow.locator('summary').click();
  await finishedRow.getByRole('button', { name: '查看任务详情' }).click();
  await later.locator('#job-status').filter({ hasText: /已暂停/ }).waitFor();
  assert.equal(inputRequests, 0);
  const result = { closedSeconds, processes, jobs: settled.map(job => ({ seed: job.seed, completedSegments: job.completedSegments,
    sealedSteps: job.sealedSteps, residentBytes: job.residentBytes, stopReason: job.stopReason })) };
  await writeFile(join(area, 'evidence.json'), JSON.stringify(result, null, 2));
  console.log(area, JSON.stringify(result));
} finally {
  await browser?.close();
  if (server.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
}
