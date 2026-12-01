import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const area = resolve(await mkdtemp(join('.runtime', 'course-workbench-')));
const jobs = join(area, 'jobs');
const runs = join(area, 'runs');
const source = 'foundation-seed';
await mkdir(jobs);
await mkdir(runs);
await cp(resolve('.runtime/refactor-baseline/course-foundation-17'), join(runs, source), { recursive: true });
await writeFile(join(jobs, source + '.json'), JSON.stringify({ name: source, steps: 256, seed: 17,
  track: 'village_R01', kart: 373, learningRate: 0.0003, cores: 1, course: 'foundation', policyMode: 'speed' }));
await writeFile(join(jobs, source + '.log'), JSON.stringify({ event: 'complete', steps: 256, reason: 'target' }) + '\n');
const port = process.env.PPKDC_COURSE_PORT ?? '8927';
const origin = 'http://127.0.0.1:' + port;
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: port, PPKDC_STATE_DIR: jobs, PPKDC_RUNS_DIR: runs, PPKDC_TUNING_DIR: join(area, 'tuning') },
  windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
});
const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
let browser;
try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--disable-background-networking'],
  });
  const page = await browser.newPage();
  await page.goto(origin + '/web/#training-manual');
  const course = page.locator('#training select[name=course]');
  await course.selectOption('foundation');
  await page.getByRole('link', { name: '固参自动', exact: true }).first().click();
  assert.equal(await course.inputValue(), 'foundation');
  await page.goto(origin + '/web/#data');
  const option = page.locator('#archive-model option[value="' + source + '"]');
  await option.waitFor({ state: 'attached' });
  assert.match(await option.textContent(), /基础完赛/);
  await page.goto(origin + '/web/#training-history');
  const row = page.locator('#history-list tr[data-job="' + source + '"]');
  await row.locator('summary').click();
  await row.getByRole('button', { name: '成绩分析' }).click();
  assert.match(await page.locator('#analysis-metrics').textContent(), /基础完赛.*最近封存.*已通过/);
  const dispatched = page.waitForResponse(response => response.url().endsWith('/' + source + '/derive'));
  await page.getByRole('button', { name: '派生圈速精修' }).click();
  const result = await dispatched;
  assert.equal(result.status(), 202, result.ok() ? undefined : await result.text());
  const { name } = await result.json();
  let job;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const status = await (await fetch(origin + '/api/status')).json();
    job = status.jobs.find(row => row.name === name);
    if (['complete', 'failed'].includes(job?.status)) break;
    await setTimeout(300);
  }
  assert.equal(job?.status, 'complete', job?.error);
  assert.equal(job.course, 'refinement');
  assert.equal(job.derivedFrom.run, source);
  assert.equal(job.courseDecisions.formal + job.courseDecisions.practice, 64);
  console.log('Shared course selection, data and history source, and actual browser dispatch into refinement passed.');
} finally {
  await browser?.close();
  if (server.exitCode === null && !server.signalCode) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
}
