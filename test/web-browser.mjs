import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { prepareTrackRuntime } from '../web-sim/prepare-track-runtime.mjs';

await prepareTrackRuntime();
const { createRace, Race } = await import('../web-sim/kartsim.mjs');
const { loadNodeRoad } = await import('../web-sim/load-node.mjs');

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PPKDC_PLAYWRIGHT_ROOT ?? 'playwright');
const browserExecutable = process.env.PPKDC_BROWSER ?? join(
  process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
  'Microsoft', 'Edge', 'Application', 'msedge.exe',
);
const port = Number(process.env.PPKDC_BROWSER_TEST_PORT ?? '8791');
const origin = 'http://127.0.0.1:' + port;
const state = await mkdtemp(join(tmpdir(), 'ppkdc-browser-'));
const jobs = join(state, 'jobs');
const tuning = join(state, 'tuning');
const runs = join(state, 'runs');
await Promise.all([mkdir(jobs), mkdir(tuning), mkdir(join(runs, 'evaluation-fixture'), { recursive: true })]);
const speeds = Array.from({ length: 24 }, (_, index) => index + 137).filter(speed => ![142, 148, 152, 158].includes(speed));
const evaluations = (timeMs, sectionMs) => speeds.map(cruise =>
  ({ cruise, timeMs, outcome: 'finished', crashes: 0, segments: [[1, 0, sectionMs]] }));
await writeFile(join(runs, 'evaluation-fixture', 'evaluation.json'), JSON.stringify({
  steps: 512, config: { track: 'village_R01', kart: 373, policyMode: 'full' }, protocol: 'kart373-full-input-v1',
  baseline: evaluations(200_000, 1000), candidate: evaluations(190_000, 1200),
}));
await writeFile(join(tuning, 'providers.json'), JSON.stringify([
  { id: 'fixture-provider', model: 'fixture-model', endpoint: 'http://127.0.0.1:1/v1/chat/completions' },
]));
const task = 'telemetry-fixture';
await writeFile(join(jobs, task + '.json'), JSON.stringify({ name: task, steps: 512, cores: 1, pid: null, seed: 17, learningRate: 0.0002 }));
await writeFile(join(jobs, task + '.log'), [
  { event: 'launch', time: '2026-11-26T10:00:00Z', continued: false, learningRate: 0.0003 },
  { event: 'start', steps: 0 }, { event: 'paused', steps: 256 },
  { event: 'launch', time: '2026-11-26T10:01:00Z', continued: true, learningRate: 0.0002 },
  { event: 'start', steps: 256 }, { event: 'update', steps: 512, stepsPerSecond: 128, sessionSeconds: 2 },
  { event: 'complete', steps: 512 },
].map(event => JSON.stringify(event)).join('\n'));
const child = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: String(port), PPKDC_STATE_DIR: jobs,
    PPKDC_RUNS_DIR: runs, PPKDC_TUNING_DIR: tuning, PPKDC_WORKER_TOKEN: '' }, windowsHide: true,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const lines = createInterface({ input: child.stdout });
let browser;

try {
  const ready = await Promise.race([once(lines, 'line'), once(child, 'exit')]);
  assert.match(String(ready[0]), new RegExp(String(port)));
  const race = new Race(await loadNodeRoad());
  const actions = [];
  const trace = [];
  for (let i = 0; i < 25_000 && !race.finished; i += 1) {
    trace.push(race.followCourse(0, 150));
    actions.push(race.pressed);
  }
  assert.equal(race.finished, true);
  const hash = createHash('sha256').update(JSON.stringify(trace)).digest('hex');
  browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const live = { id: '123:456', executable: 'KartRider.exe', title: '跑跑卡丁车', width: 1280, height: 720, minimized: false };
  let clients = { status: 'detected', selected: live, confirmed: [live], unverified: [] };
  let windowRequests = 0;
  await page.route('**/api/live/client', route => {
    windowRequests += 1;
    return route.fulfill({ json: clients });
  });
  async function visit(route) {
    await page.evaluate(value => { location.hash = value; }, route);
    await page.waitForFunction(value => document.documentElement.dataset.page === value, route);
  }
  await page.goto(origin + '/web/');
  await page.waitForFunction(() => document.querySelector('#host-resources').textContent.includes('可用内存'));
  await page.waitForFunction(() => document.querySelector('#track-photo-catalog').naturalWidth > 0);
  assert.equal(await page.locator('#edit-record').count(), 0);
  assert.equal(await page.locator('.training-panel .catalog').isVisible(), false);
  await visit('settings');
  await page.locator('#theme-mode').selectOption('light');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await page.locator('#theme-mode').selectOption('dark');
  await visit('training-history');
  await page.locator('#history-filters > summary').click();
  await page.locator('#data-track').selectOption('village_R01');
  await page.locator('#data-kart').selectOption('373');
  const taskSummary = page.locator('#history-list details[data-history-id="' + task + '"]');
  await taskSummary.locator('summary').first().click();
  await taskSummary.getByRole('button', { name: '查看任务详情' }).click();
  await page.waitForFunction(() => ['training-current', 'training-history'].includes(document.documentElement.dataset.page));
  assert.equal(await page.locator('#task-list').inputValue(), task);
  assert.equal(await page.locator('#step-rate').textContent(), '128.0 步/秒');
  assert.equal(await page.locator('#session-time').textContent(), '2.0 秒');
  assert.match(await page.locator('#job-parameters').textContent(), /种子 17/);
  assert.match(await page.locator('#change-log').textContent(), /学习率 0\.0002 · 累计第 256 步生效/);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('link', { name: 'LLM 调参' }).count(), 0);
  assert.equal((await page.request.post(origin + '/api/tuning/provider-check', { data: {} })).status(), 409);
  await visit('live');
  const browserTrace = await page.evaluate(async actions => {
    const { Race, loadTrack } = await import('/web-sim/kartsim.mjs');
    const [container, index] = await Promise.all([
      fetch('/api/track/container').then(response => response.arrayBuffer()),
      fetch('/api/track/index').then(response => response.json()),
    ]);
    const race = new Race(await loadTrack(container, index));
    const trace = actions.map(action => race.step(action));
    const data = new TextEncoder().encode(JSON.stringify(trace));
    const hash = await crypto.subtle.digest('SHA-256', data);
    return { finished: race.finished, hash: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') };
  }, actions);
  assert.equal(browserTrace.finished, true);
  assert.equal(browserTrace.hash, hash);

  assert.equal(await page.locator('#auto, #manual, #key-import').count(), 0);
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  assert.deepEqual(errors, []);
  assert.equal(windowRequests, 0, 'The web workflow must not probe Windows game windows.');
  console.log('网页与后台 ' + actions.length + ' 步逐拍 SHA-256 一致。');

  await visit('data');
  const beforeTraining = await fetch(origin + '/api/status').then(response => response.json());
  if (beforeTraining.champion) {
    const champion = beforeTraining.runs.find(run => run.name === beforeTraining.champion.name);
    assert.equal(await page.locator('#evaluation-cards [data-champion] h3').getAttribute('title'), champion.name);
    assert.match(await page.locator('#champion-gap').textContent(), /^-\d/);
    assert.equal(await page.locator('#evaluation-cards canvas').count(), Math.min(2, beforeTraining.runs.length));
    if (beforeTraining.runs.length > 2) {
      await page.locator('#chart-more').click();
      assert.equal(await page.locator('#evaluation-cards canvas').count(), beforeTraining.runs.length);
      await page.locator('#chart-more').click();
    }
  }
  await page.locator('#chart-in').click();
  await page.locator('#chart-reset').click();
  await page.locator('#toggle-curves').click();
  assert.equal(await page.locator('#evaluation-cards').isVisible(), false);
  await page.locator('#toggle-curves').click();
  const reviewedRun = beforeTraining.runs.find(run => run.slowerSections?.length);
  if (reviewedRun) {
    const row = page.getByRole('row').filter({ has: page.getByRole('cell').filter({hasText: reviewedRun.name}) });
    await row.getByText('失败与较慢赛段', { exact: true }).click();
    await row.getByText(/未完赛 \d+ · 超时 \d+ · 停滞 \d+/).waitFor();
    const first = reviewedRun.slowerSections[0];
    await row.getByText(`第 ${first.lap} 圈路段 ${first.section} 慢 ${(first.medianDeltaMs / 1000).toFixed(3)} 秒 · ${first.pairedRaces} 组配对`, { exact: true }).waitFor();
    console.log('既有评估的失败分类和配对赛段用时通过网页复核。');
  }
  const savedPolicy = beforeTraining.runs.find(run => run.hasPolicy && run.candidate.every(result => result.outcome === 'finished'));

  await visit('settings');
  await page.locator('#doctor').click();
  await page.getByText('可选 · KartSim 原版 3D 资源', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('#environment-checks').textContent.includes('CPU 训练可用')
    || document.querySelector('#environment-checks').textContent.includes('PPO'), {}, { timeout: 30_000 });
  assert.ok((await page.locator('#environment-checks').textContent()).includes('通过'));
  if (process.env.PPKDC_QA_SCREENSHOT) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: process.env.PPKDC_QA_SCREENSHOT, fullPage: true });
  }
  assert.equal(windowRequests, 0, 'The web replay and environment page must not probe Windows game windows.');
  const catalog = await page.request.get(origin + '/api/catalog').then(response => response.json());
  const listedTracks = await page.request.get(origin + '/api/resources?type=tracks').then(response => response.json());
  const unavailable = catalog.tracks.find(track => track.reason && listedTracks.some(row => row.id === track.id));
  assert.ok(catalog.tracks.length > 500 && catalog.vehicles.length > 100);
  await visit('training-manual');
  const picker = page.locator('#course-picker');
  const gallery = page.locator('#selection-gallery');
  const mapSearch = gallery.getByRole('searchbox', { name: '按名称或编号查找地图' });
  const chosen = id => gallery.locator(`[data-resource-id="${id}"] button`);
  const chooseTrack = async id => {
    await picker.click();
    await mapSearch.fill(id);
    await chosen(id).click();
  };
  await picker.click();
  await gallery.getByLabel('按可用状态筛选').selectOption('unavailable');
  await mapSearch.fill(unavailable.id);
  await gallery.getByText(unavailable.reason, { exact: false }).first().waitFor();
  await gallery.getByLabel('按可用状态筛选').selectOption('ready');
  const extended = catalog.tracks.find(track => track.id === 'abyss_I02');
  assert.equal(extended.extended, true);
  await mapSearch.fill(extended.id);
  await chosen(extended.id).click();
  await visit('live');
  const runtimeRace = await createRace(await loadNodeRoad(extended.id));
  const runtimeActions = [];
  const runtimeTrace = [];
  try {
    while (!runtimeRace.finished && runtimeRace.ticks < 30_000) {
      runtimeTrace.push(runtimeRace.followCourse(0, 150));
      runtimeActions.push(runtimeRace.pressed);
    }
    assert.equal(runtimeRace.finished, true);
  } finally {
    runtimeRace.dispose();
  }
  const expectedRuntime = createHash('sha256').update(JSON.stringify(runtimeTrace)).digest('hex');
  const browserRuntime = await page.evaluate(async ({ track, sequence }) => {
    const { createRace, decodeSelectedTrack } = await import('/web-sim/kartsim.mjs');
    const response = await fetch('/api/track/model?track=' + encodeURIComponent(track.id));
    const road = await decodeSelectedTrack(new Uint8Array(await response.arrayBuffer()), track);
    const race = await createRace(road);
    try {
      const states = sequence.map(pressed => race.step(pressed));
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(states)));
      return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    } finally {
      race.dispose();
    }
  }, { track: extended, sequence: runtimeActions });
  assert.equal(browserRuntime, expectedRuntime);
  console.log('扩展赛道移动道路、障碍和事件运行时通过三圈逐拍网页对照。');
  await visit('training-manual');
  await chooseTrack('village_F01');
  assert.match(await page.locator('#catalog-course-spec').textContent(), /独立计时练习/);
  await chooseTrack('china_R11');
  await page.locator('#kart-picker').click();
  await gallery.getByRole('searchbox', { name: '按名称或编号查找车型' }).fill('1466');
  await chosen('1466').click();
  assert.match(await page.locator('#catalog-course-spec').textContent(), /1 圈/);
  assert.match(await page.locator('#catalog-current-kart').textContent(), /游侠 V1/);
  if (savedPolicy) {
    await page.locator('#model-picker').click();
    await chosen(savedPolicy.name).click();
    assert.match(await page.locator('#training-source-help').textContent(), /此图车首次训练/);
    await page.locator('#model-picker').click();
    await chosen('').click();
  }
  const cross = await page.request.post(origin + '/api/training', {
    data: { steps: 256, seed: 17, learningRate: 0.0003, track: 'china_R11', kart: 1466,
      resume: savedPolicy?.name ?? 'missing-policy' },
  });
  assert.equal(cross.status(), 400);
  if (savedPolicy) assert.match((await cross.json()).error, /来源模型必须/);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#catalog-current-kart').textContent.includes('1466'));
  assert.match(await page.locator('#catalog-current-kart').textContent(), /游侠 V1/);
  assert.deepEqual(errors, []);
  console.log('多赛道检索、禁用原因、DataPack3 选图、车型切换、跨组合模型拒绝及重载恢复通过。');
  if (process.env.PPKDC_TEST_LIVE_UI === '1') {
    await visit('settings');
    await page.locator('#detect-live').click();
    await page.getByText('已自动识别游戏窗口。', { exact: true }).waitFor();
    assert.match(await page.locator('#live-clients').textContent(), /KartRider\.exe · 1280 × 720/);
    clients = { status: 'ambiguous', selected: null, confirmed: [live, { ...live, id: '222:333', executable: 'KartRider64.exe' }], unverified: [] };
    await page.locator('#detect-live').click();
    await page.locator('#live-window').selectOption('222:333');
    await page.getByText('已选中游戏窗口。', { exact: true }).waitFor();
    clients = { status: 'pending', selected: null, confirmed: [], unverified: [],
      pending: [{ ...live, width: 300, height: 210, responding: false }] };
    await page.locator('#detect-live').click();
    await page.getByText('已发现游戏进程，等待可用的主窗口。', { exact: true }).waitFor();
    assert.match(await page.locator('#live-clients').textContent(), /窗口无响应/);
    assert.equal(await page.locator('#live-choice').isVisible(), false);
  }
  if (process.env.PPKDC_TEST_TRAINING === '1') {
    await visit('training-manual');
    const selection = { track: 'china_R11', kart: 1466 };
    const query = '?' + new URLSearchParams(selection);
    await page.locator('#budget-unit').selectOption('steps');
    await page.locator('#training [name=steps]').evaluate(input => { input.value = '256'; input.dispatchEvent(new Event('input')); });
    const response = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/training'));
    await page.getByRole('button', { name: '派发后台训练' }).click();
    const accepted = await response;
    assert.equal(accepted.status(), 202);
    const { name } = await accepted.json();
    await page.close();
    const deadline = Date.now() + 90_000;
    let finished = false;
    while (Date.now() < deadline) {
      const { jobs, runs } = await fetch(origin + '/api/status' + query).then(response => response.json());
      const job = jobs.find(job => job.name === name);
      if (job?.status === 'failed') assert.fail(job.error);
      const run = runs.find(run => run.name === name);
      if (run) {
        assert.equal(job.track, selection.track);
        assert.equal(job.kart, selection.kart);
        assert.equal(run.config.track, selection.track);
        assert.equal(run.config.kart, selection.kart);
        const policy = await fetch(origin + '/api/runs/' + name + '/policy.json').then(response => response.json());
        assert.equal(policy.track, selection.track);
        assert.equal(policy.kart, selection.kart);
        const defaultStatus = await fetch(origin + '/api/status').then(response => response.json());
        assert.ok(!defaultStatus.runs.some(run => run.name === name));
        console.log('网页派发任务 ' + name + '，关闭网页后仍完成并保存评估。');
        finished = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(finished, true, '关闭网页后的训练未在时限内完成。');
  }
} finally {
  if (browser) await browser.close();
  lines.close();
  if (child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close');
    child.kill();
    await closed;
  }
  await rm(state, { recursive: true });
}
