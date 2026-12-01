import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PPKDC_PLAYWRIGHT_ROOT ?? 'playwright');
const browserExecutable = process.env.PPKDC_BROWSER ?? join(
  process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe',
);
const port = Number(process.env.PPKDC_ORIGINAL_PORT ?? 8876);
const origin = 'http://127.0.0.1:' + port;
const output = resolve(process.argv[2] ?? join('.runtime', 'test-fixtures', '_original-web', Date.now().toString()));
const maximumWallMs = Number(process.env.PPKDC_ORIGINAL_TIMEOUT_MS ?? 900_000);
const bundlePath = '/assets/index-DoW2rQpI.js';
const source = await readFile(join('.runtime', 'KartSim-main', 'mirror', bundlePath.slice(1)), 'utf8');
const marker = 'const r=t.getTrack().getRouteState(t.getPhysics()),s=t.session.lifecycle.tick({rawNowMs:e';
const at = source.indexOf(marker);
assert.ok(at >= 0 && at === source.lastIndexOf(marker), 'The pinned original time-attack code does not match.');
const prefix = source.slice(0, at);
const lineNumber = prefix.split('\n').length - 1;
const columnNumber = at - prefix.lastIndexOf('\n') - 1;

await mkdir(output, { recursive: true });
const tracePath = join(output, 'trace.jsonl');
await writeFile(tracePath, '', { flag: 'wx' });
const write = event => appendFile(tracePath, JSON.stringify(event) + '\n');
const server = spawn(process.execPath, ['tools/serve-original-web.mjs', String(port)], {
  windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
let page;
let blocked = 0;
const errors = [];

async function observeRace(context) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Debugger.enable');
  const { breakpointId, locations } = await cdp.send('Debugger.setBreakpointByUrl', {
    url: origin + bundlePath, lineNumber, columnNumber,
  });
  assert.equal(locations.length, 1, 'Could not attach the read-only observer to the original bundle.');
  let listening = true;
  let result;
  const hit = new Promise((resolveHit, rejectHit) => {
    cdp.on('Debugger.paused', async event => {
      if (!listening) return;
      listening = false;
      try {
        assert.ok(event.hitBreakpoints.includes(breakpointId));
        result = await cdp.send('Debugger.evaluateOnCallFrame', {
          callFrameId: event.callFrames[0].callFrameId,
          // This closure reads original state. Steering and pedals only use Chromium keyboard input.
          expression: `globalThis.__ppkdcReadRace = () => {
            const track = t.getTrack(), kart = t.getPhysics(), life = t.session.lifecycle;
            const route = track.getRouteState(kart);
            const { position, forward } = kart.body;
            const speed = kart.displaySpeedKmh();
            const near = track.sampleRoute(kart, 5 + speed * .045);
            const far = track.sampleRoute(kart, 15 + speed * .15);
            const dx = near.point?.x - position.x, dz = near.point?.z - position.z;
            const angle = near.sampled ? Math.atan2(forward.z * dx - forward.x * dz, forward.x * dx + forward.z * dz) : null;
            const bend = near.sampled && far.sampled ? Math.atan2(near.direction.z * far.direction.x - near.direction.x * far.direction.z,
              near.direction.x * far.direction.x + near.direction.z * far.direction.z) : null;
            return { lap: route.lap, section: route.section, distance: route.distance,
              position: [position.x, position.z], forward: [forward.x, forward.z], speed, angle, bend,
              crashes: kart.timeAttackResultCounts().crashCount, totalLaps: track.data.lapTarget,
              phase: life.phase, countdown: life.countdownSubstate, elapsedMs: life.finishElapsedMs,
              bestLapMs: life.bestLapMs, rawTick: this.milliseconds };
          }; true`,
          returnByValue: true, silent: true,
        });
        await cdp.send('Debugger.removeBreakpoint', { breakpointId });
        await cdp.send('Debugger.resume');
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'Original observer failed.');
        resolveHit();
      } catch (error) {
        await cdp.send('Debugger.resume').catch(() => {});
        rejectHit(error);
      }
    });
  });
  return { cdp, hit };
}

function wantedKeys(state) {
  const { angle, bend, speed } = state;
  if (angle === null || bend === null || state.elapsedMs > 0) return [];
  const target = Math.max(32, 127 - 125 * Math.abs(bend) - 35 * Math.abs(angle));
  const result = [];
  if (angle > .028) result.push('ArrowLeft');
  if (angle < -.028) result.push('ArrowRight');
  if (speed < target - 2) result.push('ArrowUp');
  if (speed > target + 7) result.push('ArrowDown');
  return result;
}

let pressed = [];
async function setKeys(next) {
  for (const key of pressed) if (!next.includes(key)) await page.keyboard.up(key);
  for (const key of next) if (!pressed.includes(key)) await page.keyboard.down(key);
  pressed = next;
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw new Error('Original server did not start.'); })]);
  browser = await chromium.launch({ executablePath: browserExecutable, headless: true, args: [
    '--disable-background-networking', '--use-angle=swiftshader', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: .5 });
  await context.route('**/*', route => {
    if (route.request().url().startsWith(origin + '/')) return route.continue();
    blocked += 1;
    return route.abort();
  });
  page = await context.newPage();
  page.on('pageerror', error => { if (errors.length < 10) errors.push(error.message); });
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  await page.getByText('使用在线资源', { exact: true }).click({ timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector('.startup-loading')?.classList.contains('is-complete'), {}, { timeout: 75_000 });
  await setTimeout(4000);
  // The original game draws these panels to canvas. Coordinates are in its 1280 × 720 logical viewport.
  await page.mouse.click(645, 542);
  await page.keyboard.type('Ppkdc07');
  await page.mouse.click(640, 584);
  await setTimeout(2000);
  await page.mouse.click(639, 584);
  await setTimeout(1200);
  await page.mouse.click(1080, 574);
  await setTimeout(5000);
  await page.mouse.click(662, 90);
  await setTimeout(3200);
  await page.mouse.click(1093, 120);
  await page.keyboard.insertText('正义');
  await page.keyboard.press('Enter');
  await setTimeout(1400);
  await page.mouse.dblclick(510, 376);
  await setTimeout(1400);
  await page.screenshot({ path: join(output, 'vehicle.png') });
  await page.mouse.click(573, 654);
  await setTimeout(1200);
  const observer = await observeRace(context);
  await page.mouse.click(1065, 514);
  await Promise.race([observer.hit, setTimeout(100_000, undefined, { ref: false }).then(() => { throw new Error('Original race did not expose its first tick.'); })]);
  await observer.cdp.detach();
  const started = Date.now();
  let sampled = 0;
  let last;
  let lastStatus = '';
  const circuits = new Map();
  while (Date.now() - started < maximumWallMs) {
    last = await page.evaluate(() => globalThis.__ppkdcReadRace());
    assert.equal(last.totalLaps, 2);
    if (!circuits.has(last.lap)) circuits.set(last.lap, new Set());
    circuits.get(last.lap).add(last.section);
    const status = last.lap + ':' + last.section;
    if (status !== lastStatus || Date.now() - sampled > 2500 || last.elapsedMs > 0) {
      await write({ wallSeconds: (Date.now() - started) / 1000, ...last, keys: pressed });
      lastStatus = status;
      sampled = Date.now();
    }
    if (last.elapsedMs > 0 && last.lap > 2) break;
    await setKeys(wantedKeys(last));
    await setTimeout(36);
  }
  await setKeys([]);
  assert.ok(last?.elapsedMs > 0 && last.lap > 2, 'Original race timed out before the natural finish.');
  const expectedSections = Array.from({ length: 61 }, (_, index) => index);
  for (const lap of [1, 2]) {
    assert.deepEqual([...circuits.get(lap) ?? []], expectedSections, `Original lap ${lap} did not visit every route section in order.`);
  }
  assert.equal(blocked, 0, 'The tested activity attempted to leave loopback.');
  assert.deepEqual(errors, []);
  await setTimeout(12_000);
  await page.screenshot({ path: join(output, 'result.png') });
  const report = {
    version: 'v39.11', bundleSha256: createHash('sha256').update(source, 'utf8').digest('hex'),
    track: 'village_R01', vehicle: '正义 HT+', vehicleId: 373, lapTarget: 2,
    elapsedMs: last.elapsedMs, bestLapMs: last.bestLapMs, crashes: last.crashes,
    sections: Object.fromEntries([...circuits].map(([lap, values]) => [lap, [...values]])),
    keyboardOnly: true, blocked, errors,
  };
  await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} catch (error) {
  if (page) await page.screenshot({ path: join(output, 'failure.png'), timeout: 10_000 }).catch(() => {});
  throw error;
} finally {
  if (browser) await browser.close();
  if (server.exitCode === null) { const closed = once(server, 'close'); server.kill(); await closed; }
}
