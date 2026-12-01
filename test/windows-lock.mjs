import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

assert.equal(process.platform, 'win32');
assert.ok(process.argv[2], 'Provide a new directory for the lock-screen evidence.');
const dir = resolve(process.argv[2]);
const readyOnly = process.argv.includes('--check-ready');
await mkdir(dir);
const state = join(dir, 'jobs');
const soakLog = join(dir, 'baseline.jsonl');
const lockLog = join(dir, 'session.jsonl');
const port = Number(process.env.PPKDC_LOCK_PORT ?? 8797);
const origin = `http://127.0.0.1:${port}`;
const launcher = process.execPath;
const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT ?? 'playwright');
const executablePath = process.env.PPKDC_BROWSER ?? join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
let browser;
let name;
const children = [];

function launch(exe, args, options = {}) {
  const child = spawn(exe, args, { windowsHide: true, stdio: 'inherit', ...options });
  children.push(child);
  return child;
}

async function until(read, description, seconds = 45) {
  const end = Date.now() + seconds * 1000;
  do {
    const value = await read();
    if (value) return value;
    await setTimeout(1000);
  } while (Date.now() < end);
  assert.fail(description);
}

async function status() {
  const reply = await fetch(origin + '/api/status', { signal: AbortSignal.timeout(3500) });
  assert.ok(reply.ok);
  return reply.json();
}

async function job() {
  const current = (await status()).jobs.find(entry => entry.name === name);
  assert.notEqual(current?.status, 'failed', current?.error);
  return current;
}

async function readSession() {
  const data = await readFile(lockLog, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const lastLine = data.trim().split(/\r?\n/).at(-1);
  try { return JSON.parse(lastLine); } catch { return undefined; }
}

async function openConsole() {
  browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });
  const page = await browser.newPage();
  await page.route('**/api/live/client', route => route.fulfill({ json: { status: 'unavailable' } }));
  await page.goto(origin + '/web/#training-manual');
  return page;
}

async function reopenAndPause(minimumProgress) {
  const page = await openConsole();
  await page.getByRole('link', { name: /^当前任务/ }).click();
  const card = page.locator('#current-job-cards [data-job="' + name + '"]');
  await card.locator('details.task-details > summary').click();
  await card.getByRole('button', { name: '查看任务档案' }).click();
  await page.waitForFunction(name => document.querySelector('#task-list').value === name, name);
  const displayed = await page.locator('#job-status').textContent();
  assert.ok(Number(displayed.match(/(\d+) \/ \d+ 步/)?.[1]) >= minimumProgress, displayed);
  const paused = page.waitForResponse(response => response.url() === origin + '/api/training/' + name + '/pause');
  await page.locator('#pause').click();
  assert.equal((await paused).status(), 202);
  const checkpoint = await until(async () => {
    const current = await job();
    return current?.status === 'paused' && current.recoverable && { progress: current.progress, recoverable: true };
  }, 'The PPO checkpoint was not sealed at pause.');
  return { displayed, checkpoint };
}

async function observeLock(initial) {
  let firstLocked;
  let lastLocked;
  let lastTime;
  const after = await until(async () => {
    const session = await readSession();
    if (!session || session.time === lastTime) return;
    lastTime = session.time;
    const current = await job();
    assert.equal(current.pid, initial.pid);
    assert.equal(current.status, 'running');
    const sample = { ...session, observedAt: new Date().toISOString(), progress: current.progress,
      sessionSeconds: current.sessionSeconds, pid: current.pid };
    await appendFile(join(dir, 'combined.jsonl'), JSON.stringify(sample) + '\n');
    if (session.state === 'locked') {
      firstLocked ??= sample;
      lastLocked = sample;
    }
    if (session.state === 'unlocked' && lastLocked) return sample;
  }, 'No full lock and unlock cycle was observed before the deadline.', 300);

  assert.ok(lastLocked.ticks > firstLocked.ticks && lastLocked.progress > firstLocked.progress,
    'The baseline and PPO need more than one progress sample while Windows reports a locked session.');
  assert.ok(Date.parse(lastLocked.sampleTime) > Date.parse(firstLocked.time), 'No new baseline write inside the locked interval.');
  return { firstLocked, lastLocked, after, ...(await reopenAndPause(lastLocked.progress)) };
}

try {
  const service = launch(launcher, ['web-sim/server.mjs'], {
    env: { ...process.env, PPKDC_PORT: String(port), PPKDC_STATE_DIR: state, PPKDC_RUNS_DIR: join(dir, 'runs'),
      PPKDC_TUNING_DIR: join(dir, 'tuning'), PPKDC_WORKER_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [ready] = await Promise.race([once(service.stdout, 'data'), once(service, 'exit')]);
  assert.match(String(ready), new RegExp(String(port)));
  const soak = launch(launcher, ['--no-warnings',
    '--import', './.runtime/KartSim-main/client/src/physics/node-raw-test-hook.mjs',
    '--import', './.runtime/KartSim-main/client/node_modules/tsx/dist/loader.mjs',
    'test/web-endurance.mjs', soakLog, '390', '4']);
  const constraints = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$p = Get-Process -Id ${soak.pid}; $mask = $p.ProcessorAffinity.ToInt64(); $p.ProcessorAffinity = [IntPtr]($mask -band (-$mask)); $p.PriorityClass = 'BelowNormal'; [ordered]@{affinity = $p.ProcessorAffinity.ToInt64(); priority = [string]$p.PriorityClass} | ConvertTo-Json -Compress`],
  { windowsHide: true, encoding: 'utf8' });
  const baselineCpu = JSON.parse(constraints);
  assert.equal(baselineCpu.priority, 'BelowNormal');
  await until(async () => (await readFile(soakLog).catch(() => null))?.length, 'The baseline did not start.');
  launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    'test/observe-windows-lock.ps1', '-SoakLog', soakLog, '-LockLog', lockLog, '-SampleSeconds', '2', '-TimeoutSeconds', '380']);
  const beforePage = await openConsole();
  await beforePage.locator('#budget-unit').selectOption('steps');
  await beforePage.locator('input[name=steps]').evaluate(input => { input.value = '524288'; input.dispatchEvent(new Event('input')); });
  const started = beforePage.waitForResponse(response => response.url() === origin + '/api/training'
    && response.request().method() === 'POST');
  await beforePage.getByRole('button', { name: '派发后台训练' }).click();
  const response = await started;
  assert.equal(response.status(), 202, await response.text());
  ({ name } = await response.json());
  await browser.close();
  browser = undefined;
  const initial = await until(async () => {
    const current = await job();
    const session = await readSession();
    return current?.progress > 0 && session?.state === 'unlocked' && { session, progress: current.progress, pid: current.pid };
  }, 'The one-core PPO job or Windows session observer did not start.');
  await writeFile(join(dir, 'ready.json'), JSON.stringify({ name, baselineCpu, initial }, null, 2));
  console.log(`READY ${name} | browser closed | progress ${initial.progress}`);

  const observed = readyOnly ? await reopenAndPause(initial.progress) : await observeLock(initial);
  const report = { name, baselineCpu, initial, readyOnly, ...observed };
  await writeFile(join(dir, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  if (name) {
    const current = await job().catch(() => null);
    if (current?.status === 'running') {
      const reply = await fetch(origin + '/api/training/' + name + '/pause', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (!reply?.ok) console.error(`Could not request pause for the test job ${name}.`);
    }
  }
  if (browser) await browser.close();
  for (const child of children.reverse()) if (child.exitCode === null && child.signalCode === null) child.kill();
}
