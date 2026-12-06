import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const area = await mkdtemp(join('.runtime', 'refactor-control-'));
const settings = { nSteps: 64, batchSize: 32, nEpochs: 1, stallSeconds: 1, timeoutSeconds: 16 };
const port = Number(process.env.PPKDC_TEST_PORT ?? 8897);
const origin = 'http://127.0.0.1:' + port;
const tuning = join(area, 'tuning');
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: String(port), PPKDC_STATE_DIR: resolve(area, 'jobs'),
    PPKDC_RUNS_DIR: resolve(area, 'runs'), PPKDC_TUNING_DIR: resolve(tuning) },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
let name;

async function api(path, value, expected = 200) {
  const response = await fetch(origin + path, value === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin }, body: JSON.stringify(value),
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

async function waitFor(predicate, limit = 120_000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const result = await predicate();
    if (result) return result;
    await setTimeout(180);
  }
  assert.fail('Control did not reach the requested state.');
}

async function job() {
  const result = (await api('/api/status')).jobs.find(job => job.name === name);
  if (result?.status === 'failed') assert.fail(result.error);
  return result;
}

async function browserPages() {
  const modulePath = process.env.PPKDC_PLAYWRIGHT_ROOT;
  if (!modulePath) return;
  const { chromium } = createRequire(import.meta.url)(modulePath);
  const browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking'],
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/web/');
    await page.waitForFunction(() => !document.querySelector('#kart-picker').disabled);
    await page.waitForFunction(() => document.querySelector('#host-resources').textContent.includes('可用内存'));
    assert.equal(await page.locator('.monitor-panel').isVisible(), false);
    assert.equal(await page.locator('#current-stage').count(), 0);
    assert.equal(await page.getByRole('link', { name: '实机回放', exact: true }).first().isVisible(), true);
    const { host } = await api('/api/status');
    const context = page.locator('.training-context');
    const setupCards = context.locator(':scope > *');
    const labels = ['模型', '地图', '车型', '训练环境'];
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const route of ['overview', 'training-manual', 'training-fixed', 'training-current', 'training-history', 'data',
        'resources-client', 'resources-tracks', 'resources-vehicles', 'settings', 'live']) {
        await page.evaluate(hash => { location.hash = hash; }, route);
        await page.waitForFunction(expected => document.documentElement.dataset.page === expected, route);
        if (route.startsWith('resources-')) await page.locator('#resources-content form').waitFor({ state: 'attached' });
        if (route === 'training-manual' || route === 'training-fixed') {
          const bounds = await setupCards.evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()));
          assert.equal(bounds.length, 4, route + ' setup cards');
          assert.ok(bounds.every(card => card.width > card.height && card.height > 0), route + ' wide cards at ' + width);
          const columns = width >= 1024 ? 4 : width === 768 ? 2 : 1;
          bounds.forEach((card, index) => {
            if (index % columns) {
              const previous = bounds[index - 1];
              assert.ok(Math.abs(card.top - previous.top) < 2 && previous.right <= card.left, route + ' same row at ' + width);
            } else if (index) {
              const above = bounds[index - columns];
              assert.ok(card.top >= above.bottom && Math.abs(card.left - above.left) < 2, route + ' wraps at ' + width);
            }
          });
          if (width === 1440) {
            assert.deepEqual(await setupCards.locator('.setup-label:visible').allInnerTexts(), labels);
            const hostInfo = await context.locator(':scope > .setup-machine #host-resources').innerText();
            assert.ok(hostInfo.includes(host.cpus + ' 逻辑核') && hostInfo.includes((host.memoryBytes / 2 ** 30).toFixed(1) + ' GiB'), hostInfo);
            for (const label of labels.slice(0, 3)) {
              const picker = context.getByRole('button', { name: '选择训练' + label, exact: true });
              await picker.press('Enter');
              const gallery = page.getByRole('dialog', { name: '选择训练' + label, exact: true });
              await gallery.getByRole('heading', { name: label + '汇总', exact: true }).waitFor();
              await page.keyboard.press('Escape');
              await gallery.waitFor({ state: 'hidden' });
              assert.ok(await picker.evaluate(button => button === document.activeElement));
            }
          }
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2),
          'page overflow: ' + route + ' at ' + width);
        if (width === 1440 && !route.startsWith('training-')) {
          assert.ok(await page.locator('.layout').evaluate(layout => layout.getBoundingClientRect().left >= 40));
        }
      }
    }
    const maps = await api('/api/resources?type=tracks');
    assert.equal(new Set(maps.map(row => row.id.toLowerCase())).size, maps.length);
    assert.ok(maps.some(row => row.id === 'village_R01' && row.theme === 'village'));
    assert.ok(!maps.some(row => row.id === 'facelift_village_R01'));
    await page.goto(origin + '/web/#resources-tracks');
    await page.getByRole('heading', { name: '地图汇总' }).waitFor();
    await page.getByRole('button', { name: /^城镇 / }).click();
    await page.getByRole('heading', { name: '城镇', exact: true }).waitFor();
    await page.getByRole('searchbox', { name: '按名称或编号查找地图' }).fill('village_R01');
    const town = page.locator('[data-resource-id="village_R01"]');
    await town.locator('.resource-preview[data-loaded]').waitFor();
    await page.getByRole('combobox', { name: '按赛制筛选' }).selectOption('item');
    await page.getByText('在「城镇」中没有符合条件的地图。', { exact: true }).waitFor();
    await page.getByRole('button', { name: '在全部地图搜索' }).press('Enter');
    await page.getByRole('heading', { name: '全部地图', exact: true }).waitFor();
    assert.equal(await page.getByRole('searchbox', { name: '按名称或编号查找地图' }).inputValue(), 'village_R01');
    assert.equal(await page.getByRole('combobox', { name: '按赛制筛选' }).inputValue(), 'item');
    await page.getByRole('combobox', { name: '按赛制筛选' }).selectOption('');
    assert.equal(await page.locator('#resources-content li[data-resource-id]').first().getAttribute('data-resource-id'), 'village_R01');
    assert.ok(await page.locator('.resource-browser').evaluate(board => {
      const groups = board.querySelector('aside').getBoundingClientRect();
      const filters = board.querySelector('.resource-search').getBoundingClientRect();
      const results = board.querySelector('.resource-detail').getBoundingClientRect();
      return groups.right < filters.left && groups.right < results.left && filters.bottom <= results.top;
    }));
    await page.goto(origin + '/web/#resources-vehicles');
    await page.getByRole('heading', { name: '车型汇总' }).waitFor();
    await page.getByRole('button', { name: /^8代半 HT\+ / }).press('Enter');
    await page.getByRole('heading', { name: '8代半 HT+', exact: true }).waitFor();
    await page.getByRole('searchbox', { name: '按名称或编号查找车型' }).fill('正义');
    await page.locator('[data-resource-id="373"]').waitFor();
    await page.getByRole('link', { name: '实机回放', exact: true }).first().click();
    await page.getByRole('heading', { name: '实机回放', exact: true }).waitFor();
    const replayCards = page.locator('section[data-page="live"] .setup-context > *');
    assert.deepEqual(await replayCards.evaluateAll(items => items.map(item => item.getAttribute('aria-label'))),
      ['选择实跑模型', '选择实跑地图', '选择实跑车型']);
    await page.getByRole('link', { name: '训练', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#training [type=submit]').disabled);
    const categories = page.locator('#training-parameters > .parameter-category:visible');
    const groupTitles = () => categories.locator('h3').allTextContents();
    const basic = page.locator('#training-basic');
    const boundsOf = items => items.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().toJSON()));
    const onSameRow = (first, second) => Math.abs(first.top - second.top) < 2 && first.right <= second.left;
    const checkCardLayout = async () => {
      assert.equal(await categories.locator('.parameter-category').count(), 0);
      assert.equal(await page.locator('#training-parameters .parameter-row .parameter-row').count(), 0);
      const [grid] = await boundsOf(page.locator('#training-parameters'));
      const [bar, ...others] = await boundsOf(categories);
      assert.ok(Math.abs(bar.width - grid.width) < 2 && others.every(card => card.top >= bar.bottom), 'full-width basic toolbar');
      assert.ok(others.every(card => card.right <= grid.right + 1 && card.left >= grid.left - 1));
      if (page.viewportSize().width >= 1024) {
        const controls = await boundsOf(basic.locator('.standard-fields > .parameter-row:visible'));
        assert.ok(controls.slice(1).every((control, index) => onSameRow(controls[index], control)), 'basic controls fit in one row');
        if (others.length >= 2) assert.ok(onSameRow(others[0], others[1]), 'two category cards below the toolbar');
      }
    };
    const checkFieldColumns = async selector => {
      const [left, right] = await boundsOf(page.locator(selector));
      assert.ok(left && right && onSameRow(left, right), 'fields share a row: ' + selector);
    };
    const checkHelp = async (row, title) => {
      const caption = row.locator('.parameter-caption');
      const label = caption.locator('label, strong');
      const help = caption.getByRole('button', { name: title + '说明' });
      const [labelBox] = await boundsOf(label);
      const [helpBox] = await boundsOf(help);
      assert.ok(helpBox.left >= labelBox.right && helpBox.left - labelBox.right <= 8, title);
      assert.ok(helpBox.width >= 24 && helpBox.height >= 24, title);
      const tooltip = row.getByRole('tooltip');
      await help.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await tooltip.waitFor();
      assert.equal(await help.getAttribute('aria-describedby'), await tooltip.getAttribute('id'));
      await help.press('Escape');
      assert.ok(!await tooltip.isVisible());
    };
    assert.deepEqual(await groupTitles(), ['基础参数', '训练奖励']);
    for (const key of ['#parameter-mode', '#budget-unit', '#race-target', '[name=course]', '[name=environments]']) {
      assert.ok(await basic.locator(key).isVisible(), key);
    }
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await checkCardLayout();
    }
    await checkHelp(basic.locator('.parameter-row').filter({ has: page.locator('#parameter-mode') }), '参数设置');
    assert.equal(await page.locator('#player-options').evaluate(item => item.open), false);
    assert.equal(await page.locator('#reward-count').innerText(), '9 项');
    await page.locator('#player-options summary').click();
    await checkFieldColumns('#player-options .standard-fields > .parameter-row:visible');
    assert.equal(await page.locator('#race-target').isVisible(), true);
    assert.equal(await page.locator('#budget-unit option[value=steps]').count(), 0);
    assert.equal(await page.locator('[name=environments]').inputValue(), '1');
    await page.locator('#budget-unit').selectOption('hours');
    assert.equal(await page.locator('#hour-target').getAttribute('type'), 'number');
    assert.equal(await page.locator('#hour-target').isVisible(), true);
    assert.equal(await page.locator('[name=environments]').inputValue(), '16');
    await page.locator('[name=environments]').fill('1');
    await page.locator('#budget-unit').selectOption('races');
    await page.locator('#budget-unit').selectOption('hours');
    assert.equal(await page.locator('[name=environments]').inputValue(), '1');
    const hint = page.getByRole('button', { name: '虚拟车数量说明' });
    await hint.hover();
    await page.getByRole('tooltip').filter({ hasText: '同一个 AI' }).waitFor();
    await hint.focus();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('tooltip').filter({ hasText: '同一个 AI' }).isVisible(), false);
    await page.locator('#track-photo-catalog').waitFor();
    assert.equal(await page.locator('#selection-gallery').isVisible(), false);
    if (process.env.PPKDC_DESK_QA_DIR) {
      await page.locator('#desk-kart-photo').waitFor({ timeout: 15_000 }).catch(() => {});
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: join(process.env.PPKDC_DESK_QA_DIR, 'new-task-desktop.png') });
      await page.setViewportSize({ width: 390, height: 850 });
      await page.screenshot({ path: join(process.env.PPKDC_DESK_QA_DIR, 'new-task-mobile.png') });
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    assert.equal(await page.locator('#player-options').isVisible(), true);
    assert.equal(await page.locator('#training-settings').isVisible(), false);
    const launches = [];
    await page.route('**/api/training', route => {
      launches.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { name: 'ui-submission' } });
    });
    const form = page.locator('#training');
    const launch = async text => {
      const response = page.waitForResponse(origin + '/api/training');
      await form.getByRole('button', { name: text }).click();
      assert.equal((await response).status(), 202);
      await page.waitForURL('**/#training-current');
      await page.locator('#new-again').click();
    };
    const drivingSwitches = ['startBoost', 'nitroInventory', 'instant', 'extendedObservation', 'detailedObservation',
      'techniqueObservation', 'multiHeadActions'];
    await launch('派发后台训练');
    const simpleLaunch = launches.pop();
    assert.equal(simpleLaunch.policyMode, 'full');
    for (const key of drivingSwitches) assert.equal(simpleLaunch.settings[key], true, key);
    await page.locator('#player-options [name=crashPenalty]').fill('8');
    await page.locator('#parameter-mode').selectOption('pro');
    await checkHelp(form.locator('.parameter-row').filter({ has: page.locator('[name=nSteps]') }), '每次采样步数');
    assert.ok((await groupTitles()).length >= 5);
    await checkCardLayout();
    await checkFieldColumns('#player-options .standard-fields > .parameter-row:visible');
    await checkFieldColumns('[data-settings-group="驾驶协议"] .standard-fields > .parameter-row:visible');
    for (const key of drivingSwitches) assert.ok(await form.locator('[name="' + key + '"]').isChecked(), key);
    assert.equal(await page.locator('#training [name=crashPenalty]').inputValue(), '8');
    await page.locator('#training [name=crashPenalty]').evaluate(input => { input.value = '6'; });
    await page.locator('#parameter-mode').selectOption('simple');
    assert.equal(await page.locator('#player-options [name=crashPenalty]').inputValue(), '6');
    await page.locator('#parameter-mode').selectOption('custom');
    await checkCardLayout();
    await page.getByRole('combobox', { name: '添加参数' }).selectOption('crashPenalty');
    assert.ok(await page.locator('[data-settings-group="奖励"] [data-key="crashPenalty"]').isVisible());
    await page.getByLabel('最大值').fill('10');
    await page.getByRole('button', { name: '确认参数范围' }).click();
    await checkHelp(form.locator('[data-key=crashPenalty]'), '每次碰撞扣分');
    assert.equal(await page.getByLabel('数值', { exact: true }).inputValue(), '6');
    const importFile = (min, max, value, extra = {}) => page.locator('#custom-parameter-file').setInputFiles({
      name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
        format: 'ppkdc-training-parameters-v1', parameters: { crashPenalty: { min, max, value }, ...extra },
      })),
    });
    await importFile(0, 5, 9);
    await page.getByText('每次碰撞扣分的范围或数值无效。', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('数值', { exact: true }).inputValue(), '6');
    await importFile(0, 10, 4, { environments: { min: 2, max: 8, value: 4 }, finishReward: { min: 0, max: 30, value: 15 } });
    await page.getByText('参数已导入，请确认数值。', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-key=crashPenalty]').getByLabel('数值').inputValue(), '4');
    await checkFieldColumns('#player-options .custom-fields > .parameter-row:visible');
    await page.locator('#budget-unit').selectOption('races');
    assert.equal(await page.locator('#training-basic [data-key=environments]').isVisible(), false);
    assert.equal(await page.locator('#training-basic [name=environments]').inputValue(), '1');
    await page.locator('#race-target').fill('12');
    await page.locator('#training-model-name').fill('工作台模型');
    await launch('派发后台训练');
    await page.getByRole('link', { name: '固参自动', exact: true }).click();
    assert.equal(await page.locator('#race-target').inputValue(), '12');
    assert.equal(await page.locator('#parameter-mode').inputValue(), 'custom');
    assert.equal(await page.locator('[data-key=crashPenalty]').getByLabel('数值').inputValue(), '4');
    assert.equal(await page.locator('#training-model-name').inputValue(), '工作台模型');
    await launch('开始持续训练');
    assert.equal(launches[0].targetRaces, 12);
    assert.equal(launches[0].modelLabel, '工作台模型');
    assert.equal(launches[0].fastestOnly, true);
    for (const key of drivingSwitches) assert.equal(launches[0].settings[key], true, key);
    assert.equal(launches[0].customParameters.parameters.crashPenalty.value, 4);
    assert.deepEqual(launches[0].customParameters.parameters.environments, { min: 1, max: 1, value: 1 });
    assert.deepEqual(launches[1], { ...launches[0], automatic: true });
    await page.locator('#budget-unit').selectOption('hours');
    assert.equal(await page.locator('[data-key=environments]').getByLabel('数值').inputValue(), '4');

    await page.locator('#parameter-mode').selectOption('pro');
    await form.locator('[name=extendedObservation]').uncheck();
    await form.locator('[name=seeds]').fill('17, 29');
    await page.locator('#budget-unit').selectOption('hours');
    await page.locator('#hour-target').fill('1.25');
    await form.locator('[name=environments]').fill('4');
    await form.locator('[name=course]').selectOption('drill');
    await form.locator('[name=focusSection]').fill('15');
    await form.locator('[name=flyingStart]').check();
    await launch('开始持续训练');
    await page.getByRole('link', { name: '手动调参', exact: true }).click();
    assert.equal(await page.locator('#parameter-mode').inputValue(), 'pro');
    assert.equal(await page.locator('#hour-target').inputValue(), '1.25');
    assert.equal(await form.locator('[name=seeds]').inputValue(), '17, 29');
    await launch('派发后台训练');
    assert.equal(launches[3].trainingHours, 1.25);
    assert.equal(launches[3].settings.environments, 4);
    assert.equal(launches[3].focusSection, 15);
    assert.equal(launches[3].flyingStart, true);
    assert.equal(launches[3].settings.extendedObservation, false);
    assert.deepEqual(launches[3].seeds, [17, 29]);
    assert.deepEqual(launches[2], { ...launches[3], automatic: true });
    assert.equal(await page.locator('[name=nSteps][aria-describedby]').count(), 1);
    assert.equal(await page.locator('#training-parameters').evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length), 2);

    const best = { outcome: 'finished', timeMs: 80000, crashes: 2, endGauge: 0.35, endNitro: 1, final500Ms: 9500 };
    const last = { outcome: 'stalled', timeMs: 12000, crashes: 1 };
    const monitor = { best, last, recent: [best, { ...best, timeMs: 84000 }, last], stage: 1,
      exports: { best: true, last: true }, driverReady: true, pace: { elapsedSeconds: 1800, speedup: 10,
        drivenHours: 5, updatedAt: Date.now(), nextRaceAt: Date.now() + 120000 } };
    const automatic = { name: 'ui-automatic', automatic: true, targetRaces: 10, status: 'evaluating', progress: 96,
      createdAt: '2026-12-01T09:00:00Z', monitor,
      completedRaces: 14, sealedRaces: 10, steps: 256, completedSegments: 1, segmentProgress: 4,
      track: 'village_R01', kart: 373, seed: 17, cores: 1, policyMode: 'full', learningRate: 0.0003, episodes: [], recoverable: true, hasPolicy: true };
    const history = { ...automatic, name: 'ui-history', status: 'complete', createdAt: '2026-12-01T07:00:00Z', resume: 'ui-parent', automatic: false,
      episodes: [{ steps: 64, outcome: 'stalled', timeMs: 9900, distance: 147, crashes: 1 }],
      replays: { farthest: { id: 'local~ui-history~train-000000000064-aaaaaaaa', outcome: 'stalled', timeMs: 9900, distance: 147 } } };
    await page.route('**/api/status?*', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), scheduler: { slots: 1, occupied: 1, queue: [] }, jobs: [
        { ...history, name: 'zzz-earlier', createdAt: '2026-11-20T11:00:00Z', monitor: {} }, automatic, history,
      ] } });
    });
    await page.route('**/api/model-history', route => route.fulfill({ json: [{ id: history.name, label: history.name,
      history: [{ id: history.name, run: history.name, ...history, best: null, last: null, races: 1,
        evaluationCount: 0, completeCount: 0, records: [], checkpoints: [], canAnalyze: true }] }] }));
    let pauseRequest, resumeRequest;
    await page.route('**/api/training/ui-automatic/pause', route => {
      pauseRequest = route.request().postDataJSON();
      automatic.status = 'paused';
      return route.fulfill({ status: 202, json: { name: automatic.name } });
    });
    await page.route('**/api/training/ui-automatic/resume', route => {
      resumeRequest = route.request().postDataJSON();
      automatic.status = 'queued';
      return route.fulfill({ status: 202, json: { name: automatic.name } });
    });
    await page.getByRole('link', { name: /^当前任务/ }).click();
    const cards = page.locator('#current-job-cards article[data-job="ui-automatic"]');
    await cards.waitFor();
    await page.getByRole('link', { name: '新建任务', exact: true }).first().click();
    await page.locator('#training button[type=submit]:enabled').waitFor();
    await page.locator('#launch-hint').filter({ hasText: '训练槽已满，派发后将排队' }).waitFor();
    await page.getByRole('link', { name: /^当前任务/ }).click();
    await cards.waitFor();
    if (process.env.PPKDC_DESK_QA_DIR) await page.screenshot({ path: join(process.env.PPKDC_DESK_QA_DIR, 'current-task-desktop.png') });
    assert.equal(await page.locator('#current-job-cards article[data-job]').count(), 1);
    assert.equal(await cards.locator('.task-art img').count(), 2);
    assert.match(await cards.locator('.task-score').first().innerText(), /1:20\.000/);
    await cards.locator('.task-score').first().locator('summary').click();
    assert.match(await cards.locator('.task-score').first().innerText(), /35\.0%/);
    assert.match(await cards.locator('.task-score').last().innerText(), /未完赛/);
    assert.match(await cards.locator('.task-trend').innerText(), /1:22\.000/);
    assert.equal(await cards.locator('.task-trend svg circle').count(), 2);
    await cards.locator('details.task-details > summary').click();
    assert.match(await cards.locator('.task-pace').innerText(), /10×/);
    for (const which of ['best', 'last']) assert.equal(await cards.locator('a[href$="which=' + which + '"]').count(), 1);
    assert.equal(await cards.getByRole('progressbar').evaluate(meter => meter.value), 40);
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), 'populated task card at ' + width);
    }
    await cards.getByRole('button', { name: '成绩分析' }).click();
    await page.getByRole('dialog', { name: '成绩分析' }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('dialog', { name: '成绩分析' }).isVisible(), false);
    await cards.getByRole('button', { name: '查看任务档案' }).click();
    const inspector = page.locator('#task-inspector');
    await inspector.locator('#job-status').filter({ hasText: /已保存 1 段 · 当前段 4 \/ 10 局 · 累计 14 局/ }).waitFor();
    assert.equal(await inspector.locator('#progress').evaluate(meter => meter.value), 0.4);
    await page.keyboard.press('Escape');
    await cards.getByRole('button', { name: '封存后停止' }).click();
    await cards.waitFor({ state: 'detached' });
    assert.deepEqual(pauseRequest, {});
    await page.getByRole('link', { name: '历史任务', exact: true }).click();
    const taskTable = page.locator('#history-list table');
    await taskTable.locator('tr[data-job="ui-automatic"]').waitFor();
    assert.deepEqual(await taskTable.getByRole('columnheader').allTextContents(),
      ['模型', '地图 / 车型', '状态', '最佳完赛', '最近测跑', '创建时间', '操作']);
    assert.deepEqual(await taskTable.locator('tbody tr').evaluateAll(rows => rows.map(row => row.dataset.job)),
      ['ui-automatic', 'ui-history', 'zzz-earlier']);
    const pausedRow = taskTable.locator('tr[data-job="ui-automatic"]');
    await pausedRow.locator('summary').click();
    await pausedRow.getByRole('button', { name: '接着练' }).click();
    await inspector.locator('#job-status').filter({ hasText: /已暂停/ }).waitFor();
    assert.ok(await page.locator('#resume-hours').isDisabled());
    await page.locator('#continue').click();
    await waitFor(() => resumeRequest);
    assert.deepEqual(resumeRequest, { fromBest: true, learningRate: 0.0003, appendRaces: 10 });
    if (await inspector.isVisible()) await page.keyboard.press('Escape');
    await page.getByRole('link', { name: '历史任务', exact: true }).click();
    await pausedRow.waitFor({ state: 'detached' });
    const completedRow = taskTable.locator('tr[data-job="ui-history"]');
    assert.ok((await completedRow.innerText()).includes('未完赛'));
    await completedRow.locator('summary').click();
    await completedRow.getByRole('button', { name: '继承链' }).click();
    await page.getByRole('dialog', { name: '任务继承链与当时参数' }).getByText(/从 ui-parent/).waitFor();
    await page.keyboard.press('Escape');
    if (!await completedRow.getByRole('button', { name: '成绩分析' }).isVisible()) await completedRow.locator('summary').click();
    await completedRow.getByRole('button', { name: '成绩分析' }).click();
    const analysis = page.getByRole('dialog', { name: '成绩分析' });
    const farthest = analysis.getByRole('button', { name: '最远未完赛 · 147 米' });
    await farthest.waitFor();
    await page.route('**/api/records/local~ui-history~train-000000000064-aaaaaaaa', route => route.fulfill({ status: 200, json: {} }));
    await farthest.click();
    await page.waitForFunction(() => location.hash === '#live');
    await page.getByRole('link', { name: '训练', exact: true }).click();
    assert.equal(await page.getByRole('link', { name: 'LLM 调参', exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function browserModel(run) {
  const modulePath = process.env.PPKDC_PLAYWRIGHT_ROOT;
  if (!modulePath) return;
  const { chromium } = createRequire(import.meta.url)(modulePath);
  const browser = await chromium.launch({
    executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const page = await browser.newPage();
    await page.goto(origin + '/web/#data');
    await page.locator('#archive-model').selectOption(run);
    await page.locator('#archive-history').click();
    await page.getByRole('dialog', { name: '训练历史' }).getByRole('list', { name: '训练记录' }).locator(':scope > li').first().waitFor();
    await page.keyboard.press('Escape');
    await page.goto(origin + '/web/#training-history');
    const row = page.locator('#history-list tr[data-job="' + run + '"]');
    await row.locator('summary').click();
    await row.getByRole('button', { name: '实机跑（3D）' }).click();
    const feedback = page.locator('#scene-playback-status');
    const canvas = page.locator('#game-scene');
    await page.waitForFunction(() => {
      const game = document.querySelector('#game-scene').contentWindow.__kartRenderQaApp;
      return document.querySelector('#scene-playback-status').textContent.startsWith('无法播放') ||
        game?.presenter.stageName === 'TimeAttackStage' && game.session.cameraMode === 'drive' && game.engineRenderStats.triangles > 0;
    }, {}, { timeout: 90_000 });
    assert.ok(!(await feedback.textContent()).startsWith('无法播放'), await feedback.textContent());
    const pause = page.locator('#pause-3d');
    await pause.click();
    const frozen = await page.locator('#scene-run-readout').textContent();
    await setTimeout(400);
    assert.equal(await page.locator('#scene-run-readout').textContent(), frozen);
    await pause.click();
    await page.waitForFunction(() => document.querySelector('#game-scene').dataset.result ||
      document.querySelector('#scene-playback-status').textContent.startsWith('无法播放'), {}, { timeout: 50_000 });
    const value = await canvas.getAttribute('data-result');
    assert.ok(value, await feedback.textContent());
    assert.ok(JSON.parse(value).elapsedMs > 0);
    await page.getByRole('button', { name: '保存本局记录' }).click();
    if (JSON.parse(value).finished) {
      await page.getByText('本局已保存。', { exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector('#race-record').value.startsWith('import~'));
      const saved = await page.locator('#race-record').inputValue();
      assert.ok((await api('/api/records/' + saved)).edges.length > 0);
    } else await page.getByText('本局未入库。游戏记录保留通过验证的同赛制前十。', { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
}

async function backendControls() {
  for (const route of ['provider-config', 'provider-check', 'suggest', 'approve', 'auto', 'learning-rate-lock']) {
    assert.match((await api('/api/tuning/' + route, {}, 409)).error, /该功能尚未开发完毕/);
  }
  const catalog = await api('/api/catalog');
  const track = catalog.tracks.find(row => row.id === 'village_R01');
  const source = { format: 'ppkdc-key-edges-v1', configuration: {
    ...track, track: track.id, kart: 373, engineGrade: 5, physicsFrameMs: 16, speed: 7,
    startSlot: 0, resourceVersion: 'p3553', personalNitro: true,
  }, edges: [[0, 2, 1]], outcome: 'timeout', durationMs: 1_800_192 };
  assert.deepEqual(await api('/api/records', source, 201), { ids: [], discarded: 1 });
  const invalid = { ...source, edges: [[1, 2, 1]] };
  await api('/api/records', [source, invalid], 400);
  assert.equal((await api('/api/records/%2e%2e~bad', undefined, 404)).error, '找不到该局记录。');

  const create = { steps: 64, seed: 17, learningRate: 0.0003, cores: 1, settings };
  await api('/api/training', { ...create, fixedInterval: 100 }, 400);
  name = (await api('/api/training', { ...create, fixedInterval: 128 }, 202)).name;
  const active = await waitFor(async () => {
    const observed = await job();
    return observed?.progress >= 192 && observed.sealedSteps >= 128 && observed;
  });
  assert.equal(active.status, 'running');
  await api('/api/resources/tracks/disable', { id: 'village_R01' }, 409);
  await api('/api/resources/vehicles/disable', { id: 373 }, 409);
  const runningModel = await fetch(origin + '/api/models/' + name);
  assert.equal(runningModel.status, 200);
  assert.ok((await runningModel.arrayBuffer()).byteLength > 0);
  const records = await api('/api/records?run=' + name);
  assert.equal(records.total, 0);
  await api('/api/training/' + name + '/pause', {}, 202);
  const paused = await waitFor(async () => {
    const stopped = await job();
    return stopped?.status === 'paused' && stopped;
  });
  const log = await readFile(join(area, 'jobs', name + '.log'), 'utf8');
  assert.match(log, /"steps": 128[^\n]*"sealed": true/);
  assert.match(log, /"steps": 64[^\n]*"sealed": false/);
  await api('/api/training/' + name + '/resume', { learningRate: 0.0004 }, 400);
  await api('/api/training/' + name + '/resume', {}, 202);
  await waitFor(async () => (await job())?.progress > paused.progress);
  await api('/api/training/' + name + '/pause', {}, 202);
  await waitFor(async () => (await job())?.status === 'paused');
  const exported = await fetch(origin + '/api/models/' + name);
  assert.equal(exported.status, 200, exported.status === 200 ? undefined : await exported.text());
  const pack = await exported.arrayBuffer();
  const upload = await fetch(origin + '/api/models', {
    method: 'POST', headers: { origin, 'Content-Type': 'application/zip' }, body: pack,
  });
  const pinned = await upload.json();
  assert.equal(upload.status, 201, JSON.stringify(pinned));
  const sourceName = name;
  name = pinned.name;
  assert.notEqual(pinned.name, sourceName);
  const importedJob = await job();
  assert.equal(importedJob.sealedSteps, pinned.steps);
  await api('/api/training/' + name + '/resume', {}, 202);
  await waitFor(async () => (await job())?.progress > importedJob.progress);
  await api('/api/training/' + name + '/pause', {}, 202);
  await waitFor(async () => (await job())?.status === 'paused');
  name = undefined;
  name = (await api('/api/training', create, 202)).name;
  await waitFor(async () => (await job())?.status === 'complete');
  const policy = await api('/api/runs/' + name + '/policy.json');
  assert.equal(policy.observationSize, 114);
  assert.deepEqual(policy.policyProtocol.definition.observation.slice(94, 96), ['last-lap', 'finish-distance']);
  assert.equal(policy.policyProtocol.definition.observation.at(-1), 'mini-boost-remaining');
  assert.equal((await job()).monitor.finishAware, true);
  await browserModel(name);
  name = undefined;
  console.log('LLM read-only, one-game round trip, fixed checkpoint interval and imported model resume passed.');
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  if (process.argv.includes('--task-pages')) {
    assert.ok(process.env.PPKDC_PLAYWRIGHT_ROOT, 'Browser page verification requires Playwright.');
    await browserPages();
    console.log('Training parameter groups, current tasks and history menus passed in Edge.');
  } else {
    await browserPages();
    await backendControls();
  }
} finally {
  if (name) await writeFile(join(area, 'runs', name, 'pause.request'), '').catch(() => {});
  if (server.exitCode === null && !server.signalCode) {
    const closed = once(server, 'exit');
    server.kill();
    await closed;
  }
}
