import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { keyRecording } from '../web-sim/recording-format.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.PPKDC_PLAYWRIGHT_ROOT);
const area = await mkdtemp(resolve('.runtime', 'console-journey-'));
const port = Number(process.env.PPKDC_JOURNEY_PORT ?? 8974);
const url = number => 'http://127.0.0.1:' + number;
const services = [];
const errors = [];
async function start(script, number, extra = {}) {
  const folder = join(area, String(number));
  const proc = spawn(process.execPath, [script], { windowsHide: true, stdio: ['ignore','pipe','inherit'],
    env: { ...process.env, PPKDC_PORT: String(number), PPKDC_STATE_DIR: join(folder,'jobs'),
      PPKDC_RUNS_DIR: join(folder,'runs'), PPKDC_TUNING_DIR: join(folder,'tuning'), ...extra } });
  services.push(proc);
  await Promise.race([once(proc.stdout, 'data'), once(proc, 'exit').then(() => assert.fail('服务启动失败'))]);
}
let browser;
try {
  await start('web-sim/server.mjs', port);
  browser = await chromium.launch({ executablePath: process.env.PPKDC_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: ['--disable-background-networking', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url(port) + '/web/#training-manual', { waitUntil:'domcontentloaded', timeout: 90000 });
  const launch = page.locator('#training [type=submit]');
  await page.locator('#training [type=submit]:enabled').waitFor({ timeout: 60000 });
  const viewport = async locator => {
    const box = await locator.boundingBox();
    const { width, height } = page.viewportSize();
    assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1,
      JSON.stringify({ box, width, height }));
  };
  await viewport(launch);
  assert.equal(await page.locator('#main-navigation').isVisible(), false);
  await page.locator('#menu-toggle').press('Enter');
  await page.locator('[data-nav=settings]').press('Enter');
  assert.equal(await page.locator('#preview').isDisabled(), true);
  assert.equal(await page.locator('#restore').isDisabled(), true);
  assert.equal(await page.locator('#detect-live').isVisible(), false);
  await page.locator('#import-file').setInputFiles({ name:'invalid.zip', mimeType:'application/zip', buffer:Buffer.from('invalid') });
  await page.locator('#preview').click();
  await page.locator('#preview:enabled').waitFor();
  assert.equal(await page.locator('#restore').isDisabled(), true);
  await page.locator('#import-file').setInputFiles([]);
  assert.equal(await page.locator('#preview').isDisabled(), true);
  for (const mode of ['light','auto','dark']) {
    await page.locator('#theme-mode').selectOption(mode);
    assert.equal(await page.locator('html').getAttribute('data-theme'), mode);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.goto(url(port) + '/web/#resources-tracks');
  const resources = page.locator('#resources-content');
  const resourceSearch = resources.getByRole('searchbox');
  await resourceSearch.waitFor();
  await page.locator('.subnav:visible a[href="#resources-tracks"]').focus();
  let tabs = 0;
  while (tabs < 2 && !await resourceSearch.evaluate(input => input === document.activeElement)) {
    await page.keyboard.press('Tab');
    tabs++;
  }
  assert.ok(await resourceSearch.evaluate(input => input === document.activeElement));
  const categories = resources.getByRole('toolbar');
  const selected = categories.locator('button[aria-pressed="true"]');
  await selected.focus();
  const first = await selected.innerText();
  await page.keyboard.press('ArrowRight');
  assert.notEqual(await selected.innerText(), first);
  assert.ok(await selected.evaluate(button => document.activeElement === button));
  await page.keyboard.press('Home');
  assert.equal(await selected.innerText(), first);
  assert.equal(await categories.locator('button[tabindex="0"]').count(), 1);
  const cards = resources.locator('li[data-resource-id]');
  assert.equal(await cards.count(), 24);
  await resources.getByRole('button', { name: '显示更多' }).press('Enter');
  assert.equal(await cards.count(), 48);
  assert.ok(await cards.nth(24).evaluate(card => document.activeElement === card));
  await page.keyboard.press('Tab');
  assert.ok(await cards.nth(24).evaluate(card => card.contains(document.activeElement)));
  console.log('地图搜索按 Tab ' + tabs + ' 次到达。展开 48 项后，焦点承接第 25 项。');
  const resourceAction = page.locator('#resources-content .resource-cards li summary').nth(5);
  await resourceAction.focus();
  await resourceAction.evaluate(button => button.scrollIntoView({ block:'center' }));
  const listPosition = await page.evaluate(() => scrollY);
  assert.ok(listPosition > 640);
  let failures = 0;
  await page.route('**/api/status?*', route => { failures++; return route.fulfill({ status:503, json:{ error:'测试断线' } }); });
  await page.locator('#connection-notice').waitFor();
  assert.ok(failures >= 2);
  assert.match(await page.locator('#connection-notice').innerText(), /最近成功连接/);
  await viewport(page.locator('#connection-notice'));
  await page.unroute('**/api/status?*');
  await page.locator('#connection-notice').filter({ hasText:'连接已恢复' }).waitFor();
  await viewport(page.locator('#connection-notice'));
  await page.locator('#connection-notice').waitFor({ state:'hidden' });
  assert.equal(await page.evaluate(() => scrollY), listPosition);
  assert.ok(await resourceAction.evaluate(button => button === document.activeElement));
  await page.goto(url(port) + '/web/#training-manual');
  await page.locator('#training-model-name').fill('');
  await page.locator('#launch-hint').filter({ hasText:'填写模型名称' }).waitFor();
  assert.ok(await launch.isDisabled());
  await page.locator('#training-model-name').fill('界面验收单车');
  await page.locator('#course-picker').press('Enter');
  const gallery = page.locator('#selection-gallery');
  const search = gallery.getByRole('searchbox');
  for (const query of ['城镇高速公路','城镇 高速公路','VILLAGE_r01']) {
    await search.fill(query);
    assert.equal(await gallery.locator('li[data-resource-id]').first().getAttribute('data-resource-id'), 'village_R01');
  }
  await gallery.locator('.resource-categories button').filter({ hasText:'沙漠' }).click();
  await gallery.getByText('在「沙漠」中没有符合条件的地图。', { exact:true }).waitFor();
  await gallery.getByRole('button', { name:'在全部地图搜索' }).press('Enter');
  assert.equal(await search.inputValue(), 'VILLAGE_r01');
  assert.ok(await search.evaluate(input => input === document.activeElement));
  assert.equal(await gallery.locator('li[data-resource-id]').first().getAttribute('data-resource-id'), 'village_R01');
  await search.fill('');
  await gallery.getByLabel('按可用状态筛选').selectOption('unavailable');
  const manage = gallery.getByRole('button', { name:'管理资源' }).first();
  const assetId = await manage.evaluate(button => button.closest('li').dataset.resourceId);
  await manage.press('Enter');
  const managerSearch = page.locator('#resources-content input[type=search]');
  await managerSearch.waitFor();
  assert.equal(await managerSearch.inputValue(), assetId);
  await page.locator('#resource-return').press('Enter');
  await search.waitFor();
  assert.equal(await gallery.getByLabel('按可用状态筛选').inputValue(), 'unavailable');
  await page.keyboard.press('Escape');
  await gallery.waitFor({ state:'hidden' });
  await page.waitForFunction(() => document.activeElement.id === 'course-picker');
  await page.locator('#parameter-mode').selectOption('pro');
  const editBudget = page.locator('#edit-training-budget');
  await page.locator('#budget-unit').selectOption('hours');
  await editBudget.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'hour-target');
  await page.locator('#budget-unit').selectOption('races');
  await editBudget.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'race-target');
  await viewport(page.locator('#race-target'));
  await page.locator('#race-target').fill('0');
  await page.locator('#training-launch-summary').filter({ hasText:'训练量待修正' }).waitFor();
  assert.ok(await launch.isDisabled());
  await page.locator('#launch-fix-field').press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'race-target');
  await page.locator('#race-target').fill('1');
  const nSteps = page.locator('#training [name=nSteps]');
  await nSteps.fill('0');
  await page.locator('#parameter-mode').selectOption('simple');
  await page.locator('#launch-hint').filter({ hasText:/每次采样步数.*64.*8192/ }).waitFor();
  assert.ok(await launch.isDisabled());
  assert.ok(!await nSteps.isVisible());
  await page.locator('#launch-fix-field').press('Enter');
  assert.equal(await page.locator('#parameter-mode').inputValue(), 'pro');
  assert.ok(await nSteps.evaluate(input => input === document.activeElement && input.getAttribute('aria-invalid') === 'true'));
  for (const [key,value] of Object.entries({ nSteps:64, batchSize:32, nEpochs:1, stallSeconds:1, timeoutSeconds:16, fullTicks:16 })) {
    await page.locator('#training [name=' + key + ']').fill(String(value));
  }
  const seeds = page.locator('#training [name=seeds]');
  await seeds.fill('17,17');
  await page.locator('#launch-hint').filter({ hasText:'不同的随机种子' }).waitFor();
  assert.ok(await launch.isDisabled());
  await seeds.fill('');
  await page.locator('#training-launch-summary').filter({ hasText:'本次 1 局 · 单车' }).waitFor();
  const created = page.waitForResponse(r => r.url().endsWith('/api/training') && r.request().method() === 'POST');
  await launch.press('Enter');
  const response = await created;
  assert.equal(response.status(), 202, await response.text());
  const { name } = await response.json();
  await page.waitForURL('**/#training-current');
  const card = page.locator('#current-job-cards [data-job="' + name + '"]');
  await card.getByRole('heading', { name:/界面验收单车/ }).waitFor();
  assert.match(await card.innerText(), /等待首次正式成绩/);
  const deadline = Date.now() + 150000;
  let finished;
  while (Date.now() < deadline) {
    const { jobs } = await (await fetch(url(port) + '/api/status')).json();
    assert.equal(jobs.length, 1);
    assert.notEqual(jobs[0].status, 'failed', jobs[0].error);
    if (jobs[0].status === 'complete') { finished = jobs[0]; break; }
    await delay(700);
  }
  assert.equal(finished?.completedRaces, 1);
  await page.getByRole('link', { name:'历史任务', exact:true }).press('Enter');
  const row = page.locator('#history-list [data-job="' + name + '"]');
  await row.waitFor();
  assert.match(await row.innerText(), /界面验收单车/);
  assert.match(await row.innerText(), /已完成/);
  const resume = row.getByRole('button', { name:'接着练', exact:true });
  await resume.scrollIntoViewIfNeeded();
  await viewport(resume);
  await resume.press('Enter');
  await page.locator('#task-inspector[open]').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await resume.evaluate(b => b === document.activeElement));
  console.log('一局真实训练已封存，当前任务、窄屏历史、断连恢复和迁移预检通过。');

  const missing = { PPKDC_PYTHON: join(area,'missing-python.exe') };
  await start('web-sim/server.mjs', port + 1, missing);
  await page.goto(url(port + 1) + '/web/#training-manual');
  await page.locator('#launch-repair').waitFor();
  assert.ok(await launch.isDisabled());
  const denied = await page.request.post(url(port + 1) + '/api/training', { data: { targetRaces: 1 } });
  assert.equal(denied.status(), 409);
  assert.match(await denied.text(), /Python/);
  await page.locator('#launch-repair').press('Enter');
  const problem = page.locator('#environment-checks li').first();
  await page.waitForFunction(() => document.activeElement.matches('#environment-failures li'));
  assert.match(await problem.innerText(), /Python 与 PPO/);
  await viewport(problem.locator('strong'));
  await viewport(page.locator('#doctor'));
  await viewport(page.locator('#copy-setup-command'));
  await page.locator('#copy-setup-command').press('Enter');
  await page.locator('#setup-copy-status').filter({ hasText:/复制/ }).waitFor();
  await problem.getByText('单独修复命令', { exact:true }).press('Enter');
  assert.equal(await problem.locator('details code').innerText(), '.\\tools\\prepare-training.ps1');
  const checkedAgain = page.waitForResponse(r => r.url().endsWith('/api/environment'));
  await page.locator('#doctor').press('Enter');
  await checkedAgain;
  await page.locator('#doctor:enabled').waitFor();
  assert.match(await problem.innerText(), /Python 与 PPO/);
  assert.equal(await problem.getByRole('button', { name:'复制准备命令' }).count(), 1);
  await page.goto(url(port + 1) + '/web/#data');
  await page.locator('#archive-model').selectOption('@standalone');
  const file = page.locator('#archive-import-file');
  const importButton = page.getByRole('button', { name: '导入单局 JSON' });
  await importButton.waitFor();
  const chooser = page.waitForEvent('filechooser');
  await importButton.press('Enter');
  await (await chooser).setFiles([]);
  assert.equal(await page.locator('#archive-model').inputValue(), '@standalone');
  assert.ok(await importButton.evaluate(button => button === document.activeElement));
  await file.setInputFiles({ name:'invalid.json', mimeType:'application/json', buffer:Buffer.from('{') });
  await page.locator('#archive-action-status').filter({ hasText:/JSON/i }).waitFor();
  assert.ok(await file.isEnabled());
  const incomplete = keyRecording({ track:'village_R01', kart:373, engineGrade:5 }, [[0,2,1]], 'timeout', 16);
  await file.setInputFiles({ name:'incomplete.json', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(incomplete)) });
  await page.locator('#archive-action-status').filter({ hasText:'1 局未入库' }).waitFor();
  assert.ok(await importButton.isVisible());
  const uploaded = page.waitForResponse(r => r.url().endsWith('/api/records') && r.request().method() === 'POST');
  await file.setInputFiles(resolve('.runtime/refactor-baseline/reference-edges.json'));
  const imported = await uploaded;
  assert.equal(imported.status(), 201, await imported.text());
  const { ids } = await imported.json();
  await page.locator('#archive-action-status').filter({ hasText:'已导入 1 局' }).waitFor();
  assert.equal(await page.locator('#archive-model').inputValue(), '@standalone');
  await importButton.waitFor({ state: 'hidden' });
  await page.locator('#archive-records [data-record-id="' + ids[0] + '"] [data-action=play]').press('Enter');
  await page.locator('#pause-3d:enabled').press('Enter', { timeout: 100000 });
  assert.match(await page.locator('#scene-playback-status').innerText(), /已暂停/);
  await page.locator('#replay-return').press('Enter');
  await page.waitForFunction(() => document.activeElement.dataset.action === 'play');
  await start('web-sim/bootstrap.mjs', port + 1, { ...missing, PPKDC_SETUP_PORT: String(port + 2) });
  await page.goto(url(port + 2));
  await page.locator('[data-action=python].primary').waitFor();
  assert.match(await page.locator('#can-play').innerText(), /可以打开/);
  assert.match(await page.locator('#can-train').innerText(), /Python/);
  assert.equal(await page.locator('[data-action=assets]').isVisible(), false);
  await page.goto(pathToFileURL(resolve('web/setup-node.html')).href);
  await page.locator('#copy').press('Enter');
  await page.locator('#copy-status').filter({ hasText:/复制/ }).waitFor();
  assert.deepEqual(errors, []);
  console.log('缺 Python 的派发保护、修复定位、首次准备与缺 Node 命令通过。');
} finally {
  await browser?.close();
  for (const proc of services.reverse()) {
    if (proc.exitCode === null && !proc.signalCode) {
      const exited = once(proc,'exit');
      proc.kill();
      await exited;
    }
  }
}
