import { createRace, decodeSelectedTrack, tickMs } from '../web-sim/kartsim.mjs';
import { checkRaceConfiguration, keyRecording, pinnedGameRevision } from '../web-sim/recording-format.mjs';
import { keyReplay } from '../web-sim/recording.mjs';
import { clock, get, post, request } from './shared.mjs';

export function initializeGameLive() {
  const canvas = get('game-scene');
  const feedback = get('scene-playback-status');
  const monitor = get('scene-run-readout');
  const pause = get('pause-3d');
  const stop = get('stop-3d');
  const save = get('save-live-record');
  let running;
  let completed;

  function end() {
    if (running) {
      running.controller.abort();
      cancelAnimationFrame(running.frame);
      running.race?.dispose();
      running.scene?.dispose();
      void running.policy?.release();
    }
    running = undefined;
    pause.disabled = stop.disabled = true;
  }

  async function start(configuration, source) {
    end();
    completed = undefined;
    save.hidden = true;
    pause.textContent = '暂停';
    monitor.textContent = '';
    delete canvas.dataset.result;
    delete canvas.dataset.triangles;
    delete canvas.dataset.kartDraws;
    canvas.hidden = false;
    feedback.textContent = '正在读取游戏场景和比赛配置。';
    const player = { controller: new AbortController(), paused: false, generation: 0 };
    const { signal } = player.controller;
    running = player;
    stop.disabled = false;
    try {
      const catalog = await (await request('/api/catalog', { signal })).json();
      const track = catalog.tracks.find(item => item.id === configuration.track && !item.reason);
      const kart = catalog.vehicles.find(item => item.id === configuration.kart && !item.reason);
      if (!track || !kart) throw new Error('请先安装记录所用的图车。');
      const identity = { track: track.id, kart: kart.id, laps: track.laps, raceMode: track.raceMode,
        gameRevision: catalog.gameRevision ?? pinnedGameRevision, trackHash: track.contentHash, kartHash: kart.contentHash };
      if (source.record) checkRaceConfiguration(source.record, identity);
      const data = new Uint8Array(await (await request('/api/track/model?' +
        new URLSearchParams({ track: track.id, hash: identity.trackHash }), { signal })).arrayBuffer());
      const road = await decodeSelectedTrack(data, track);
      const vehicleData = kart.custom ? { spec: kart.physics, visual: kart.visual, dimensions: kart.dimensions } : undefined;
      let policy;
      if (source.model) {
        const { loadPolicy } = await import('../web-sim/browser-policy.mjs');
        policy = await loadPolicy('/api/runs/' + encodeURIComponent(source.model), track.id, kart.id, identity);
        if (signal.aborted) { await policy.release(); return; }
        player.policy = policy;
      }
      const settings = policy?.metadata.settings ?? {
        ...configuration, startBoost: configuration.startBoost === true, nitroInventory: configuration.nitroInventory === true,
      };
      const { openGameScene, trackRendering } = await import('./game-scene.mjs');
      const renderTrack = road.extended ? await trackRendering(identity, signal) : undefined;
      const race = await createRace(road, kart.id, { ...settings, vehicleData, renderTrack });
      if (signal.aborted) { race.dispose(); return; }
      player.race = race;
      if (source.record) checkRaceConfiguration(source.record, { ...identity, laps: race.lapTarget });
      const scene = await openGameScene(canvas, identity, signal, race.runtime?.scene);
      if (signal.aborted) { scene.dispose(); return; }
      player.scene = scene;
      pause.disabled = false;
      let state = race.state();
      const replay = source.record && keyReplay(race, source.record);
      const edges = [];
      if (policy) race.onEdges = (time, events) => edges.push(...events.map(event => [time, event.action, Number(event.down)]));
      const cruise = 150;
      let bestDistance = 0;
      let progressTime = 0;
      let remaining = 0;
      let action;
      let outcome;
      let clockStart;
      let accumulated = 0;

      function draw() {
        scene.draw(state);
        const lap = Math.max(0, Math.min(state.lap - 1, race.lapTarget));
        monitor.textContent = '已跑 ' + lap + ' / ' + race.lapTarget + ' 圈 · ' +
          clock(state.timeMs) + ' · ' + state.speedKmh.toFixed(0) + ' km/h · 碰撞 ' + state.crashes;
      }

      function finish() {
        const recorded = source.record;
        const completedLaps = Math.max(0, state.lap - 1);
        const same = (!recorded || recorded.durationMs === state.timeMs) &&
          (!recorded || recorded.crashes === undefined || recorded.crashes === state.crashes) &&
          (!recorded || recorded.completedLaps === undefined || recorded.completedLaps === completedLaps) &&
          (!recorded || recorded.section === undefined || recorded.section === state.section) &&
          (!recorded || recorded.outcome === 'unverified' || (recorded.outcome === 'finished') === state.finished);
        canvas.dataset.result = JSON.stringify({
          finished: state.finished, laps: race.lapTarget, completedLaps,
          section: state.section, elapsedMs: state.timeMs, crashes: state.crashes, matches: same,
        });
        if (recorded) {
          feedback.textContent = (state.finished ? '实际完赛 ' : '播放结束 · 未完赛 ') + clock(state.timeMs) +
            ' · 原记录 ' + clock(recorded.durationMs) + (same ? (recorded.outcome === 'finished' ? '' : ' · 已核对画面终点')
              : ' · 结果与记录有差异');
        } else {
          completed = { ...keyRecording({ ...identity, laps: race.lapTarget, engineGrade: race.engineGrade,
            startBoost: race.startBoost, nitroInventory: race.nitroInventory,
            controlMs: policy.metadata.ticksPerAction * tickMs, cruise }, edges, outcome, state.timeMs),
          stage: 'practice', crashes: state.crashes, section: state.section, completedLaps };
          save.hidden = false;
          feedback.textContent = '模型' + (state.finished ? '完赛 ' : '结束 · 未完赛 ') + clock(state.timeMs);
        }
        end();
      }

      async function step(now, generation) {
        try {
          if (signal.aborted || player.paused) return;
          if (clockStart !== undefined) accumulated += now - clockStart;
          clockStart = now;
          let budget = 240;
          while (accumulated >= tickMs && !signal.aborted && !player.paused && budget > 0) {
            budget -= 1;
            if (replay) {
              state = replay.step(state);
            } else {
              if (!remaining) {
                action = await policy.action(race, cruise);
                if (signal.aborted || player.paused || player.generation !== generation) return;
                remaining = policy.metadata.ticksPerAction;
              }
              state = policy.drive(race, action, cruise);
              remaining -= 1;
              if (state.finished) outcome = 'finished';
              else if (!remaining) {
                if (state.distance > bestDistance + (settings.stallDistance ?? 2)) {
                  bestDistance = state.distance;
                  progressTime = state.timeMs;
                }
                if (state.timeMs - progressTime >= (settings.stallSeconds ?? 12) * 1000) outcome = 'stalled';
                else if (state.timeMs >= (settings.timeoutSeconds ?? 480) * 1000) outcome = 'timeout';
              }
            }
            accumulated -= tickMs;
            if (outcome || replay?.done(state)) { draw(); finish(); return; }
          }
          draw();
          player.frame = requestAnimationFrame(now => void step(now, generation));
        } catch (error) {
          if (!signal.aborted) { feedback.textContent = '无法播放 · ' + error.message; end(); }
        }
      }

      player.resume = () => {
        clockStart = undefined;
        const generation = ++player.generation;
        player.frame = requestAnimationFrame(now => void step(now, generation));
      };
      draw();
      if (replay?.done(state)) finish();
      else {
        feedback.textContent = policy ? '模型正在现场驾驶。' : '正在逐帧执行本局记录。';
        player.resume();
      }
    } catch (error) {
      if (!signal.aborted) {
        feedback.textContent = '无法播放 · ' + error.message;
        end();
      }
    }
  }

  pause.addEventListener('click', () => {
    if (!running?.resume) return;
    running.paused = !running.paused;
    running.generation += 1;
    pause.textContent = running.paused ? '继续' : '暂停';
    if (running.paused) cancelAnimationFrame(running.frame);
    else running.resume();
  });
  stop.addEventListener('click', () => {
    end();
    feedback.textContent = '已停止播放。';
  });
  save.addEventListener('click', async () => {
    save.disabled = true;
    const record = completed;
    try {
      const { ids } = await post('/api/records', record);
      dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: '', id: ids[0] } }));
      feedback.textContent = '本局已保存。';
      save.hidden = true;
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      save.disabled = false;
    }
  });
  addEventListener('ppkdc-page', event => { if (event.detail !== 'live') end(); });
  addEventListener('ppkdc-live-record', event => void start(event.detail.configuration, { record: event.detail }));
  addEventListener('ppkdc-live-model', event => void start(event.detail, { model: event.detail.name }));
}
