import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
await Promise.all([mkdir(jobs), mkdir(tuning)]);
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
    PPKDC_TUNING_DIR: tuning, PPKDC_WORKER_TOKEN: '' }, windowsHide: true,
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
  await page.route('**/api/tuning/provider-check', route => {
    const { id } = route.request().postDataJSON();
    assert.ok(['fixture-provider', 'opencode-go-direct'].includes(id));
    return route.fulfill({ json: id === 'fixture-provider' ? { id, model: 'fixture-model' }
      : { id, model: 'glm-5.3-flash', reportedModel: 'glm-5.3-flash', billingSource: 'go' } });
  });
  await page.goto(origin + '/web/');
  await page.waitForFunction(() => document.querySelector('#host-resources').textContent.includes('可用内存'));
  await page.waitForFunction(() => document.querySelector('#track-photo-catalog').naturalWidth > 0);
  await page.locator('#edit-record').click();
  await page.locator('#record-seconds').fill('92.32');
  await page.locator('#record-editor button[value=save]').click();
  await page.waitForFunction(() => document.querySelector('#personal-best').textContent === '1:32.320');
  assert.equal(JSON.parse(await readFile(join(jobs, 'preferences', 'personal-times.json'), 'utf8')).village_R01, 92320);
  await page.locator('#theme-mode').selectOption('light');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await page.locator('#theme-mode').selectOption('dark');
  await page.getByRole('button', { name: '运行中', exact: true }).click();
  await page.getByText('当前没有运行中的任务。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '历史', exact: true }).click();
  await page.getByRole('button', { name: '查看任务 ' + task }).click();
  assert.equal(await page.locator('#task-list').inputValue(), task);
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await page.locator('#task-list').selectOption(task);
  assert.equal(await page.locator('#step-rate').textContent(), '128.0 步/秒');
  assert.equal(await page.locator('#session-time').textContent(), '2.0 秒');
  assert.match(await page.locator('#job-parameters').textContent(), /种子 17/);
  assert.match(await page.locator('#change-log').textContent(), /学习率 0\.0002 · 累计第 256 步生效/);
  await page.locator('#learning-rate-lock').check();
  await page.getByText(/参数已锁定/).waitFor();
  assert.equal((await (await page.request.get(origin + '/api/tuning')).json()).learningRateLocked, true);
  await page.locator('#learning-rate-lock').uncheck();
  await page.getByText(/未选择提供方/).waitFor();
  await page.locator('#provider').selectOption('fixture-provider');
  await page.locator('#check-provider').click();
  await page.getByText(/fixture-model · 连接和提案格式通过/).waitFor();
  const settings = page.locator('#provider-settings');
  await settings.locator('[name=preset]').selectOption('opencode-go');
  await settings.locator('[name=apiKey]').fill('browser-fixture-key');
  await settings.getByRole('button', { name: '保存连接配置' }).click();
  await page.getByText('已保存。可以验证连接。', { exact: true }).waitFor();
  const providerState = await (await page.request.get(origin + '/api/tuning')).json();
  const savedConfig = providerState.providers.find(({ id }) => id === 'opencode-go-direct');
  assert.equal(savedConfig.model, 'glm-5.3-flash');
  assert.equal(savedConfig.sessionKey, true);
  assert.equal(await settings.locator('[name=apiKey]').inputValue(), '');
  assert.ok(!JSON.stringify(providerState).includes('browser-fixture-key'));
  await page.locator('#check-provider').click();
  await page.getByText(/上游模型 glm-5\.3-flash · 计费来源 go/).waitFor();
  await page.locator('#switch-provider').click();
  await page.getByText(/opencode-go-direct · 剩余自动轮次 0/).waitFor();
  console.log('提供方配置、临时密钥、模拟 Go 连接反馈和网页交接通过。');
  await page.locator('#auto').waitFor();
  await page.waitForFunction(() => !document.querySelector('#auto').disabled, {}, { timeout: 30_000 });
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

  await page.locator('#auto').click();
  await page.waitForFunction(() => document.querySelector('#race-status').textContent.includes('已完赛'), {}, { timeout: 35_000 });
  await page.locator('#replay summary').click();
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#export-keys').click();
  const file = await (await downloadEvent).path();
  const recording = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(recording.durationMs, trace.at(-1).timeMs);
  assert.ok(recording.edges.length > 100);
  await page.locator('#key-import').setInputFiles({ name: 'replay.json', mimeType: 'application/json', buffer: await readFile(file) });
  await page.getByText(/按键回放 · 已完赛/).waitFor();
  assert.match(await page.locator('#race-status').textContent(), /碰撞 0/);
  await page.locator('#replay-rate').selectOption('4');
  await page.locator('#replay-play').click();
  await page.waitForFunction(() => document.querySelector('#scrub').valueAsNumber < Number(document.querySelector('#scrub').max));
  await page.locator('#replay-play').click();
  await page.locator('#reset').click();
  assert.equal(await page.locator('#time').textContent(), '0.000 秒');
  await page.locator('#manual').click();
  await page.keyboard.down('ArrowUp');
  await page.waitForFunction(() => parseFloat(document.querySelector('#speed').textContent) > 10);
  await page.keyboard.up('ArrowUp');
  await page.locator('#reset').click();
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  assert.deepEqual(errors, []);
  assert.equal(windowRequests, 0, 'The web workflow must not probe Windows game windows.');
  console.log('网页与后台 ' + actions.length + ' 步逐拍 SHA-256 一致，完赛、重开和键盘驾驶通过。');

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
    const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: '现场跑 ' + reviewedRun.name, exact: true }) });
    await row.getByText('失败与较慢赛段', { exact: true }).click();
    await row.getByText(/未完赛 \d+ · 超时 \d+ · 停滞 \d+/).waitFor();
    const first = reviewedRun.slowerSections[0];
    await row.getByText(`第 ${first.lap} 圈路段 ${first.section} 慢 ${(first.medianDeltaMs / 1000).toFixed(3)} 秒 · ${first.pairedRaces} 组配对`, { exact: true }).waitFor();
    console.log('既有评估的失败分类和配对赛段用时通过网页复核。');
  }
  const savedPolicy = beforeTraining.runs.find(run => run.hasPolicy && run.candidate.every(result => result.outcome === 'finished'));
  if (savedPolicy) {
    await page.getByRole('button', { name: '现场跑 ' + savedPolicy.name }).click();
    await page.waitForFunction(() => /PPO 已完赛|模型运行失败/.test(document.querySelector('#race-status').textContent),
      {}, { timeout: 35_000 });
    const expected = savedPolicy.candidate.find(result => result.cruise === 150);
    assert.equal(await page.locator('#race-status').textContent(),
      'PPO 已完赛，模拟用时 ' + (expected.timeMs / 1000).toFixed(3) + ' 秒。');
    await page.locator('#replay summary').click();
    await page.getByLabel('回放时间').press('Home');
    assert.match(await page.locator('#replay-input').textContent(), /^0\.000 秒/);
    assert.match(await page.locator('#replay-segments').textContent(), /圈 1 · 段/);
    console.log('ONNX 输出探针与 PyTorch 一致，浏览器现场完赛与后台评估用时一致。');
  }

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
  const unavailable = catalog.tracks.find(track => track.reason);
  assert.ok(catalog.tracks.length > 500 && catalog.vehicles.length > 100);
  const picker = page.locator('#course-picker');
  if (await picker.getAttribute('open') === null) await picker.locator('summary').click();
  await page.locator('#course-filter').selectOption('unavailable');
  await page.locator('#course-search').fill(unavailable.id);
  await page.locator('#course-options').getByText(unavailable.reason, { exact: false }).first().waitFor();
  await page.locator('#course-filter').selectOption('ready');
  const extended = catalog.tracks.find(track => track.id === 'abyss_I02');
  assert.equal(extended.extended, true);
  await page.locator('#course-search').fill(extended.id);
  await picker.locator('button[data-track="abyss_I02"]').click();
  await page.waitForFunction(() => !document.querySelector('#auto').disabled);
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
  await page.locator('#auto').click();
  await page.getByText('已完赛，模拟用时 199.520 秒。', { exact: true }).waitFor({ timeout: 35_000 });
  assert.equal(await page.locator('#lap').textContent(), '3 / 3');
  console.log('扩展赛道移动道路、障碍和事件运行时通过三圈逐拍网页对照。');
  await page.locator('#course-search').fill('village_F01');
  await picker.locator('button[data-track="village_F01"]').click();
  await page.waitForFunction(() => !document.querySelector('#auto').disabled);
  assert.match(await page.locator('#catalog-course-spec').textContent(), /独立计时练习/);
  await page.locator('#auto').click();
  await page.getByText('已完赛，模拟用时 31.360 秒。', { exact: true }).waitFor({ timeout: 35_000 });
  assert.equal(await page.locator('#lap').textContent(), '1 / 1');
  console.log('夺旗场地的原版独立循环道路可选择，网页单圈成绩与后台一致。');
  await page.locator('#course-search').fill('china_R11');
  await picker.locator('button[data-track="china_R11"]').click();
  await page.locator('#kart-search').fill('1466');
  await page.locator('#kart-select').selectOption('1466');
  await page.waitForFunction(() => !document.querySelector('#auto').disabled);
  assert.equal(await page.locator('#lap').textContent(), '0 / 1');
  assert.match(await page.locator('#selected-race-spec').textContent(), /游侠 V1.*1 圈/);
  if (savedPolicy) {
    const sources = await page.locator('#training [name=resume] option').evaluateAll(options => options.map(option => option.value));
    assert.ok(!sources.includes(savedPolicy.name));
  }
  const cross = await page.request.post(origin + '/api/training', {
    data: { steps: 256, seed: 17, learningRate: 0.0003, track: 'china_R11', kart: 1466,
      resume: savedPolicy?.name ?? 'missing-policy' },
  });
  assert.equal(cross.status(), 400);
  if (savedPolicy) assert.match((await cross.json()).error, /来源模型必须/);
  await page.locator('#auto').click();
  await page.waitForFunction(() => document.querySelector('#race-status').textContent.includes('243.248 秒'), {},
    { timeout: 35_000 });
  assert.equal(await page.locator('#lap').textContent(), '1 / 1');
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#auto').disabled);
  assert.match(await page.locator('#selected-race-spec').textContent(), /游侠 V1.*1 圈/);
  const selectedStatus = await page.request.get(origin + '/api/status?track=china_R11&kart=1466').then(response => response.json());
  const alternatePolicy = selectedStatus.runs.find(run => run.hasPolicy && run.candidate.some(row => row.cruise === 150));
  if (alternatePolicy) {
    await page.getByRole('button', { name: '现场跑 ' + alternatePolicy.name }).click();
    const result = alternatePolicy.candidate.find(row => row.cruise === 150);
    const outcome = { finished: '已完赛', stalled: '跑测停滞', timeout: '跑测已超时' }[result.outcome];
    await page.getByText('PPO ' + outcome + '，模拟用时 ' + (result.timeMs / 1000).toFixed(3) + ' 秒。', { exact: true })
      .waitFor({ timeout: 35_000 });
    console.log('非默认模型的浏览器推理结局和计时与后台评估一致。');
  }
  await page.locator('#demo-preset').click();
  await page.waitForFunction(() => !document.querySelector('#reference-replay').disabled);
  assert.equal(await page.locator('#kart-select').inputValue(), '1587');
  await page.locator('#training-settings details').filter({ hasText: '驾驶协议' }).locator('summary').click();
  assert.equal(await page.locator('[name=engineGrade]').inputValue(), '9');
  assert.equal(await page.locator('[name=fullTicks]').inputValue(), '1');
  await page.locator('#reference-replay').click();
  await page.getByText(/参考按键 · 当前仿真未完赛/).waitFor();
  assert.equal(await page.locator('#replay').getAttribute('open'), '');
  console.log('个人记录、主题、曲线、按键导出和复播，以及疾影参考预设通过。');
  assert.deepEqual(errors, []);
  console.log('多赛道检索、禁用原因、DataPack3 单圈完赛、车型切换、跨组合模型拒绝及重载恢复通过。');
  if (process.env.PPKDC_TEST_LIVE_UI === '1') {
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
    const selection = { track: 'china_R11', kart: 1466 };
    const query = '?' + new URLSearchParams(selection);
    await page.locator('#training [name=steps]').fill('256');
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
