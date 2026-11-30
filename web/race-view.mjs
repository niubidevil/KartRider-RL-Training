import { createRace, controls, decodeSelectedTrack, tickMs } from '../web-sim/kartsim.mjs';
import { createReplay } from './replay.mjs';
import { replayKeys, validateRecording } from '../web-sim/recording.mjs';
import { checkRaceConfiguration, pinnedGameRevision } from '../web-sim/recording-format.mjs';

import { get, request, clock } from './shared.mjs';
const canvas = get('race-canvas');
const ctx = canvas.getContext('2d');
const raceStatus = get('race-status');
const keys = {
  ArrowLeft: controls.left, ArrowRight: controls.right, ArrowUp: controls.throttle,
  ArrowDown: controls.brake, Shift: controls.drift, Control: controls.boost, Alt: controls.instant,
};
let mode = 'idle';
let pressed = 0;
let scheduled = 0;
let generation = 0;
export let playPolicy;
export let loadKeyRun;
export let reviewRecord;
let raceEvents;
let loadedRoad;

async function showTrackPhoto(photo, signal) {
  const thumbnails = ['track-photo-hero', 'track-photo-catalog'].map(get);
  for (const img of thumbnails) {
    img.hidden = true;
    img.removeAttribute('src');
  }
  get('course-preview').hidden = false;
  if (photo) {
    for (const img of thumbnails) img.src = photo;
    await Promise.all(thumbnails.map(img => img.decode()));
    if (signal.aborted) return;
    for (const img of thumbnails) img.hidden = false;
    get('course-preview').hidden = true;
  }
}
function traceCourse(context, points, project) {
  context.beginPath();
  for (const [i, point] of points.entries()) {
    if (i) context.lineTo(...project(point));
    else context.moveTo(...project(point));
  }
  context.closePath();
}

function visualize(road) {
  const points = road.sections.flatMap(section => section.frames.map(frame => frame.position));
  const xs = points.map(point => point.x);
  const zs = points.map(point => point.z);
  const minX = Math.min(...xs);
  const minZ = Math.min(...zs);
  const spreadX = Math.max(...xs) - minX;
  const spreadZ = Math.max(...zs) - minZ;
  function projection(target, inset) {
    const scale = Math.min((target.width - inset) / spreadX, (target.height - inset) / spreadZ);
    return point => [
      (point.x - minX - spreadX / 2) * scale + target.width / 2,
      (point.z - minZ - spreadZ / 2) * scale + target.height / 2,
    ];
  }
  const mini = get('course-preview');
  const map = mini.getContext('2d');
  map.clearRect(0, 0, mini.width, mini.height);
  const mapProject = projection(mini, 24);
  map.lineJoin = 'round';
  traceCourse(map, points, mapProject);
  map.strokeStyle = '#315675';
  map.lineWidth = 9;
  map.stroke();
  map.strokeStyle = '#9cd8ff';
  map.lineWidth = 2;
  map.stroke();
  map.fillStyle = '#ffcb73';
  map.beginPath();
  map.arc(...mapProject(points[0]), 4, 0, Math.PI * 2);
  map.fill();
  const project = projection(canvas, 52);
  return (state, playback = []) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceCourse(ctx, points, project);
    ctx.lineWidth = 11;
    ctx.strokeStyle = '#334d67';
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#a5bed5';
    ctx.stroke();
    if (playback.length > 1) {
      ctx.beginPath();
      ctx.moveTo(...project(playback[0].position));
      for (let i = 8; i < playback.length && playback[i].ticks <= state.ticks; i += 8) {
        ctx.lineTo(...project(playback[i].position));
      }
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#72c4ff';
      ctx.stroke();
    }
    const [x, y] = project(state.position);
    ctx.fillStyle = '#ffcb73';
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.fill();
    get('lap').textContent = Math.min(state.lap, road.lapTarget) + ' / ' + road.lapTarget;
    get('time').textContent = clock(state.timeMs);
    get('speed').textContent = state.speedKmh.toFixed(1) + ' km/h';
    get('crashes').textContent = state.crashes;
  };
}

export async function initializeRace(track, kart) {
  raceEvents?.abort();
  raceEvents = new AbortController();
  const { signal } = raceEvents;
  generation += 1;
  cancelAnimationFrame(scheduled);
  mode = 'idle';
  pressed = 0;
  playPolicy = undefined;
  loadKeyRun = undefined;
  reviewRecord = undefined;
  get('reference-replay').disabled = true;
  const buttons = ['auto', 'manual', 'reset'].map(get);
  buttons.forEach(button => { button.disabled = true; });
  get('replay').hidden = true;
  raceStatus.textContent = '正在载入赛道。';
  get('header-track-state').textContent = '载入赛道';
  const query = '?track=' + encodeURIComponent(track.id);
  void showTrackPhoto(track.thumb ? '/api/track/photo' + query : null, signal).catch(() => {});
  try {
    if (loadedRoad?.trackId !== track.id) {
      const response = await request('/api/track/model' + query, { signal });
      const data = new Uint8Array(await response.arrayBuffer());
      if (signal.aborted) return;
      const selectedRoad = await decodeSelectedTrack(data, track);
      if (signal.aborted) return;
      loadedRoad = selectedRoad;
    }
    const road = loadedRoad;
    const vehicleData = kart.custom ? { spec: kart.physics, visual: kart.visual, dimensions: kart.dimensions } : undefined;
    const race = await createRace(road, kart.id, { vehicleData });
    if (signal.aborted) {
      race.dispose();
      return;
    }
    signal.addEventListener('abort', () => race.dispose(), { once: true });
    get('header-track-state').textContent = '赛道就绪';
    const draw = visualize(road);
    const replay = createReplay(draw, signal);
    race.onStep = replay.record;
    race.onEdges = replay.edges;
    const config = { track: track.id, kart: kart.id, laps: race.lapTarget, raceMode: track.raceMode,
      gameRevision: track.gameRevision ?? pinnedGameRevision, trackHash: track.contentHash, kartHash: kart.contentHash,
      engineGrade: 5, controlMs: tickMs, startBoost: false, nitroInventory: false };
    let last = 0;
    let accumulator = 0;
    function render(now) {
      accumulator += mode === 'auto' ? tickMs * 48 : Math.min(now - last, 100);
      last = now;
      let state = race.state();
      while (accumulator >= tickMs && !state.finished) {
        accumulator -= tickMs;
        const manualControls = pressed & controls.brake ? pressed & ~controls.throttle : pressed;
        state = mode === 'auto' ? race.followCourse(0, 150) : race.step(manualControls);
      }
      draw(state);
      if (state.finished) {
        mode = 'idle';
        raceStatus.textContent = '已完赛，模拟用时 ' + clock(state.timeMs) + '。';
        replay.finish('finished');
      } else if (state.timeMs >= 480_000) {
        mode = 'idle';
        raceStatus.textContent = '跑测已超时，可以重开。';
        replay.finish('timeout');
      } else if (mode !== 'idle') {
        scheduled = requestAnimationFrame(render);
      }
    }
    function start(next) {
      generation += 1;
      cancelAnimationFrame(scheduled);
      mode = next;
      pressed = 0;
      accumulator = 0;
      last = performance.now();
      const initial = race.reset();
      replay.begin(initial, config);
      draw(initial);
      raceStatus.textContent = next === 'auto' ? '规则基线正在跑测。'
        : next === 'manual' ? '方向键驾驶，Shift 漂移，Ctrl 氮气，Alt 瞬时加速。' : '赛道就绪。';
      if (next === 'manual') canvas.focus();
      if (next !== 'idle') scheduled = requestAnimationFrame(render);
    }
    playPolicy = async name => {
      start('idle');
      const stamp = generation;
      raceStatus.textContent = '正在校验并载入模型。';
      let policyRace;
      let policy;
      try {
        const { loadPolicy } = await import('../web-sim/browser-policy.mjs');
        policy = await loadPolicy('/api/runs/' + encodeURIComponent(name), track.id, kart.id, config);
        if (stamp !== generation) return;
        const settings = policy.metadata.settings ?? {};
        policyRace = await createRace(road, kart.id, { ...settings, vehicleData });
        if (stamp !== generation) return;
        replay.begin(policyRace.state(), { ...config, engineGrade: policyRace.engineGrade, startBoost: policyRace.startBoost,
          nitroInventory: policyRace.nitroInventory, controlMs: tickMs * policy.metadata.ticksPerAction, cruise: 150 });
        policyRace.onStep = frame => { if (stamp === generation) replay.record(frame); };
        policyRace.onEdges = (time, events) => { if (stamp === generation) replay.edges(time, events); };
        raceStatus.textContent = 'PPO 正在浏览器中现场驾驶。';
        let state = policyRace.state();
        let bestDistance = 0;
        let progressTime = 0;
        let outcome;
        while (stamp === generation && !outcome) {
          for (let i = 0; i < 5 && stamp === generation && !outcome; i += 1) {
            state = await policy.step(policyRace, 150);
            // Match the Gymnasium evaluation at each policy action boundary.
            if (state.distance > bestDistance + (settings.stallDistance ?? 2)) {
              bestDistance = state.distance;
              progressTime = state.timeMs;
            }
            if (state.finished) outcome = '已完赛';
            else if (state.timeMs - progressTime >= (settings.stallSeconds ?? 12) * 1000) outcome = '跑测停滞';
            else if (state.timeMs >= (settings.timeoutSeconds ?? 480) * 1000) outcome = '跑测已超时';
          }
          if (stamp !== generation) return;
          draw(state);
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        if (stamp === generation) {
          raceStatus.textContent = 'PPO ' + outcome + '，模拟用时 ' + clock(state.timeMs) + '。';
          replay.finish(state.finished ? 'finished' : outcome === '跑测停滞' ? 'stalled' : 'timeout');
        }
      } catch (error) {
        if (stamp === generation) raceStatus.textContent = '模型运行失败。' + error.message;
      } finally {
        policyRace?.dispose();
        await policy?.release();
      }
    };
    async function showRecording(record, reference = false) {
      let player;
      try {
        validateRecording(record);
        const options = { ...record.configuration };
        checkRaceConfiguration(record, config);
        if (reference) Object.assign(options, { startBoost: true, nitroInventory: true });
        start('idle');
        const stamp = generation;
        player = await createRace(road, kart.id, { ...options, vehicleData });
        if (stamp !== generation || signal.aborted) return;
        replay.begin(player.state(), options);
        player.onStep = replay.record;
        player.onEdges = replay.edges;
        const state = replayKeys(player, record);
        const outcome = state.finished ? 'finished' : 'incomplete';
        replay.finish(outcome, true);
        raceStatus.textContent = `${reference ? '参考按键' : '按键回放'} · ${state.finished ? '已完赛' : '当前仿真未完赛'} · ${clock(state.timeMs)} · 碰撞 ${state.crashes}`;
      } catch (error) {
        if (!signal.aborted) raceStatus.textContent = '无法载入按键记录。' + error.message;
      } finally {
        player?.dispose();
      }
    }
    reviewRecord = showRecording;
    loadKeyRun = async name => {
      try {
        const records = await (await request('/api/runs/' + encodeURIComponent(name) + '/keys.json', { signal })).json();
        const sorted = records.filter(row => row.outcome === 'finished').sort((a, b) => a.durationMs - b.durationMs);
        await showRecording(sorted[0] ?? records[0]);
      } catch (error) { if (!signal.aborted) raceStatus.textContent = error.message; }
    };
    get('reference-replay').disabled = track.id !== 'village_R01' || kart.id !== 1587;
    get('reference-replay').addEventListener('click', async () => {
      try { await showRecording(await (await request('/api/reference/keys', { signal })).json(), true); }
      catch (error) { if (!signal.aborted) raceStatus.textContent = error.message; }
    }, { signal });
    get('key-import').addEventListener('change', async event => {
      const file = event.target.files[0];
      if (!file) return;
      try {
        if (file.size > 30_000_000) throw new Error('按键文件超过 30 MB。');
        const data = JSON.parse(await file.text());
        await showRecording(Array.isArray(data) ? data.find(row => row.outcome === 'finished') ?? data[0] : data);
      } catch (error) { if (!signal.aborted) raceStatus.textContent = error.message; }
      event.target.value = '';
    }, { signal });
    get('auto').addEventListener('click', () => start('auto'), { signal });
    get('manual').addEventListener('click', () => start('manual'), { signal });
    get('reset').addEventListener('click', () => start('idle'), { signal });
    for (const type of ['keydown', 'keyup']) {
      window.addEventListener(type, event => {
        if (mode !== 'manual' || !keys[event.key] ||
            event.target.closest?.('input, select, textarea, button')) return;
        event.preventDefault();
        if (type === 'keydown') pressed |= keys[event.key];
        else pressed &= ~keys[event.key];
      }, { signal });
    }
    window.addEventListener('blur', () => { pressed = 0; }, { signal });
    buttons.forEach(button => { button.disabled = false; });
    start('idle');
  } catch (error) {
    if (!signal.aborted) {
      raceStatus.textContent = '赛道载入失败。' + error.message;
      get('header-track-state').textContent = '载入失败';
    }
  }
}
