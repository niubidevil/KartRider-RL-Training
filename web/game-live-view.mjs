import { enterLive, setPlaying } from './live-workspace.mjs';
import { selectionTitle } from './race-selection.mjs';
import { checkRaceConfiguration, keyRecording, recordFrameMs } from '../web-sim/recording-format.mjs';
import { raceClock, get, post, request } from './shared.mjs';
import { liveMap } from './live-map.mjs';

const nativePage = './native-race.html';

export function initializeGameLive() {
  const frame = get('game-scene');
  const loading = get('scene-loading');
  const loadingStep = get('scene-loading-step');
  const photo = get('scene-loading-photo');
  photo.onload = () => { photo.hidden = false; };
  photo.onerror = () => { photo.hidden = true; };
  const feedback = get('scene-playback-status');
  const monitor = get('scene-run-readout');
  const pause = get('pause-3d');
  const stop = get('stop-3d');
  const save = get('save-live-record');
  const prepare = get('prepare-native-assets');
  const theater = get('live-theater');
  const volume = get('live-volume');
  const mute = get('live-mute');
  const size = get('live-size');
  const language = get('live-language');
  const laps = get('live-laps');
  let running;
  let completed;
  let missing;
  let preparedUrl;
  let sequence = 0;
  volume.value = localStorage.getItem('ppkdc-live-volume') ?? '65';
  mute.checked = localStorage.getItem('ppkdc-live-muted') === 'true';
  size.value = localStorage.getItem('ppkdc-live-size') ?? 'fit';
  theater.dataset.size = size.value;
  function applyVolume() {
    running?.driver?.setVolume(mute.checked ? 0 : volume.valueAsNumber / 100);
    localStorage.setItem('ppkdc-live-volume', volume.value);
    localStorage.setItem('ppkdc-live-muted', String(mute.checked));
  }
  volume.addEventListener('input', applyVolume);
  mute.addEventListener('change', applyVolume);
  language.addEventListener('change', () => frame.contentWindow?.ppkdcNativeRace?.setGameLocale(language.value));
  size.addEventListener('change', () => {
    theater.dataset.size = size.value;
    localStorage.setItem('ppkdc-live-size', size.value);
  });

  function announce(message) {
    if (feedback.textContent !== message) feedback.textContent = message;
  }
  function prepareGame() {
    if (preparedUrl) return;
    const url = new URL(nativePage, location.href);
    url.searchParams.set('view', String(++sequence));
    preparedUrl = url.href;
    frame.contentWindow.location.replace(preparedUrl);
  }

  function end() {
    if (running) {
      running.controller.abort();
      running.driver?.close();
      running = undefined;
    }
    setPlaying(false);
    save.hidden = true;
    completed = undefined;
    frame.hidden = true;
    frame.inert = false;
    loading.hidden = true;
    theater.hidden = true;
    monitor.textContent = '';
    if (preparedUrl) frame.contentWindow.location.replace('about:blank');
    preparedUrl = undefined;
    pause.disabled = stop.disabled = true;
    language.disabled = true;
  }

  async function waitForGame(signal) {
    const expected = preparedUrl;
    const currentGame = () => frame.contentWindow?.location.href === expected ? frame.contentWindow.ppkdcNativeRace : undefined;
    const ready = currentGame();
    if (ready) return ready;
    if (frame.contentWindow?.location.href === expected && frame.contentDocument?.readyState === 'complete') {
      throw new Error('KartSim 原版页面未能初始化。');
    }
    await new Promise((resolve, reject) => {
      function loaded() {
        if (frame.contentWindow?.location.href !== expected) return;
        frame.removeEventListener('load', loaded);
        resolve();
      }
      frame.addEventListener('load', loaded, { signal });
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const game = currentGame();
    if (!game) throw new Error('KartSim 原版页面未能初始化。');
    return game;
  }

  async function start(configuration, source) {
    if (running) end();
    completed = undefined;
    missing = undefined;
    prepare.hidden = true;
    prepare.disabled = false;
    save.hidden = true;
    save.disabled = false;
    pause.textContent = '暂停';
    monitor.textContent = '';
    delete frame.dataset.result;
    const player = { source, controller: new AbortController(), paused: false };
    setPlaying(true);
    get('live-race-title').textContent = selectionTitle(configuration);
    get('live-race-context').textContent = source.record ? '单局回放' : '模型实跑 · ' + (source.label || source.model);
    get('live-score-block').hidden = !source.record;
    get('live-race-score').textContent = source.record ? raceClock(source.record.durationMs) : '';
    requestAnimationFrame(() => {
      if (running === player && document.documentElement.dataset.page === 'live') get('live-race-title').focus({ preventScroll: true });
    });
    frame.hidden = false;
    frame.inert = true;
    theater.hidden = false;
    get('scene-loading-title').textContent = selectionTitle(configuration);
    loadingStep.textContent = '正在打开比赛画面…';
    photo.hidden = true;
    photo.src = '/api/track/photo?' + new URLSearchParams({ track: configuration.track });
    loading.hidden = false;
    const map = get('live-map');
    map.getContext('2d').clearRect(0, 0, map.width, map.height);
    laps.textContent = '正在等待完赛圈速。';
    feedback.textContent = '';
    let draw;
    let shownLaps = 0;
    const { signal } = player.controller;
    running = player;
    stop.disabled = false;
    prepareGame();

    function fail(error) {
      if (signal.aborted) return;
      feedback.textContent = '无法播放 · ' + error.message;
      end();
      if (Array.isArray(error.files) && error.files.length) {
        missing = { configuration, source, names: error.files };
        prepare.hidden = false;
      }
    }

    const deadline = setTimeout(() => fail(new Error('KartSim 原版比赛启动超时。')), 120_000);
    try {
      const [catalog, game] = await Promise.all([
        request('/api/catalog', { signal }).then(response => response.json()), waitForGame(signal),
      ]);
      if (signal.aborted) return;
      language.value = game.gameLocale();
      language.disabled = false;
      const track = catalog.tracks.find(item => item.id === configuration.track && !item.reason);
      const kart = catalog.vehicles.find(item => item.id === configuration.kart && !item.reason);
      if (!track || !kart) throw new Error('请先安装记录所用的图车。');
      const identity = { track: track.id, kart: kart.id, laps: track.laps, raceMode: track.raceMode,
        gameRevision: catalog.gameRevision, trackHash: track.contentHash, kartHash: kart.contentHash };
      get('live-race-context').textContent = [source.record ? '单局回放' : '模型实跑 · ' + (source.label || source.model),
        track.laps + ' 圈', track.raceMode === 'timed-practice' ? '独立计时' : '单人计时'].join(' · ');
      if (source.record) checkRaceConfiguration(source.record, identity);
      player.driver = await game.play(track, kart, identity, source, {
        fail,
        loading(message) { if (!signal.aborted) loadingStep.textContent = message; },
        ready(road) {
          if (signal.aborted) return;
          draw = liveMap(map, road);
          loading.hidden = true;
          frame.inert = false;
          announce('比赛画面已就绪，等待发车。');
        },
        update(state, lapTimes) {
          if (signal.aborted) return;
          pause.disabled = false;
          if (!player.paused && !player.finished) announce(source.record ? 'KartSim 正在播放本局。' : '模型正在 KartSim 中驾驶。');
          const lap = Math.max(0, Math.min(state.lap - 1, track.laps));
          monitor.textContent = '已跑 ' + lap + ' / ' + track.laps + ' 圈 · ' + raceClock(state.timeMs) +
            ' · ' + state.speedKmh.toFixed(0) + ' km/h · 碰撞 ' + state.crashes;
          draw?.(state);
          if (lapTimes.length !== shownLaps) {
            shownLaps = lapTimes.length;
            laps.textContent = lapTimes.map((time, index) => '第 ' + (index + 1) + ' 圈 ' + raceClock(time)).join(' · ');
          }
        },
        finish({ state, settings, outcome, edges, ticksPerAction, cruise, raceProtocol }) {
          if (signal.aborted) return;
          player.finished = true;
          const recorded = source.record;
          const completedLaps = Math.max(0, state.lap - 1);
          const same = (!recorded || recorded.durationMs === state.timeMs) &&
            (!recorded || recorded.crashes === undefined || recorded.crashes === state.crashes) &&
            (!recorded || recorded.completedLaps === undefined || recorded.completedLaps === completedLaps) &&
            (!recorded || recorded.section === undefined || recorded.section === state.section) &&
            (!recorded || recorded.outcome === 'unverified' || (recorded.outcome === 'finished') === state.finished);
          frame.dataset.result = JSON.stringify({ finished: state.finished, laps: track.laps, completedLaps,
            section: state.section, elapsedMs: state.timeMs, crashes: state.crashes, matches: same });
          pause.disabled = true;
          if (recorded) {
            feedback.textContent = (state.finished ? '实际完赛 ' : '播放结束 · 未完赛 ') + raceClock(state.timeMs) +
              (recorded.importInfo?.timing === 'scheduled-go-v1'
                ? ' · 参考发车计时 ' + raceClock(recorded.durationMs - recordFrameMs)
                : ' · 原记录 ' + raceClock(recorded.durationMs)) + (same ? '' : ' · 结果与记录有差异');
          } else {
            completed = { ...keyRecording({ ...identity, ...settings, controlMs: ticksPerAction * recordFrameMs, cruise },
              edges, outcome, state.timeMs), stage: 'practice', crashes: state.crashes, section: state.section, completedLaps,
              ...(raceProtocol ? { raceProtocol } : {}) };
            save.hidden = false;
            feedback.textContent = '模型' + (state.finished ? '完赛 ' : '结束 · 未完赛 ') + raceClock(state.timeMs);
          }
        },
      });
      if (signal.aborted) player.driver.close();
      else applyVolume();
    } catch (error) {
      fail(error);
    } finally {
      clearTimeout(deadline);
    }
  }

  pause.addEventListener('click', () => {
    if (!running?.driver) return;
    running.paused = !running.paused;
    running.driver.pause(running.paused);
    pause.textContent = running.paused ? '继续' : '暂停';
    announce(running.paused ? '已暂停。' : running.source.record ? 'KartSim 正在播放本局。' : '模型正在 KartSim 中驾驶。');
  });
  stop.addEventListener('click', () => {
    end();
    feedback.textContent = '已停止播放。';
    get(get('model-mode').getAttribute('aria-pressed') === 'true' ? 'play-live-model' : 'play-3d').focus();
  });
  save.addEventListener('click', async () => {
    const record = completed;
    if (!record) return;
    save.disabled = true;
    try {
      const { ids } = await post('/api/records', record);
      if (completed !== record) return;
      if (!ids.length) {
        feedback.textContent = '本局未入库。游戏记录保留通过验证的同赛制前十。';
        return;
      }
      dispatchEvent(new CustomEvent('ppkdc-record-run', { detail: { run: '', id: ids[0], autoplay: false } }));
      feedback.textContent = '本局已保存。';
      save.hidden = true;
      completed = undefined;
    } catch (error) {
      if (completed === record) feedback.textContent = error.message;
    } finally {
      if (completed === record) save.disabled = false;
    }
  });
  prepare.addEventListener('click', async () => {
    const pending = missing;
    if (!pending) return;
    prepare.disabled = true;
    feedback.textContent = '正在下载并校验原版比赛所缺资源。';
    try {
      await post('/api/resources/native-assets', { names: pending.names });
      if (missing === pending) void start(pending.configuration, pending.source);
    } catch (error) {
      if (missing === pending) {
        feedback.textContent = error.message;
        prepare.disabled = false;
      }
    }
  });
  function reset() {
    missing = undefined;
    prepare.hidden = true;
    end();
    announce('');
  }
  addEventListener('ppkdc-live-mode-change', reset);
  addEventListener('ppkdc-page', event => {
    if (event.detail !== 'live') {
      reset();
    }
    else prepareGame();
  });
  addEventListener('ppkdc-live-record', event => void start(event.detail.configuration, { record: event.detail }));
  addEventListener('ppkdc-live-model', event => {
    enterLive('model', event.detail.trigger);
    void start(event.detail, { model: event.detail.name, label: event.detail.label || get('live-model-title').textContent,
      generation: event.detail.generation });
  });
}
