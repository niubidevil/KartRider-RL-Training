import { controls } from '../web-sim/kartsim.mjs';
import { keyRecording } from '../web-sim/recording.mjs';

const defaults = [
  [controls.left, '左'], [controls.right, '右'], [controls.throttle, '油门'],
  [controls.brake, '制动'], [controls.drift, '漂移'], [controls.boost, '喷射'], [controls.instant, '瞬时加速'],
];

export function createReplay(draw, signal) {
  const panel = document.getElementById('replay');
  const scrub = document.getElementById('scrub');
  const readout = document.getElementById('replay-input');
  const segments = document.getElementById('replay-segments');
  const play = document.getElementById('replay-play');
  const rate = document.getElementById('replay-rate');
  const exportButton = document.getElementById('export-keys');
  const lights = defaults.map(([, name]) => {
    const node = document.createElement('span');
    node.textContent = name;
    return node;
  });
  document.getElementById('key-lights').replaceChildren(...lights);
  let frames = [];
  let edges = [];
  let configuration;
  let outcome;
  let animation = 0;
  let cursor = 0;
  let last = 0;
  const seconds = ms => (ms / 1000).toFixed(3) + ' 秒';
  function show(index) {
    const frame = frames[index];
    draw(frame, frames);
    const keys = defaults.filter(([bit]) => frame.pressed & bit).map(([, name]) => name);
    for (const [key, [bit]] of defaults.entries()) lights[key].toggleAttribute('data-down', Boolean(frame.pressed & bit));
    readout.textContent = seconds(frame.timeMs) + ' · 按键 ' + (keys.join('、') || '无');
    scrub.setAttribute('aria-valuetext', readout.textContent);
  }
  function stop() {
    cancelAnimationFrame(animation);
    animation = 0;
    play.textContent = '播放';
  }
  function animate(now) {
    cursor += (now - last) * Number(rate.value) / 16;
    last = now;
    const frame = Math.min(Math.floor(cursor), frames.length - 1);
    scrub.value = frame;
    show(frame);
    if (frame + 1 >= frames.length) stop();
    else animation = requestAnimationFrame(animate);
  }
  play.addEventListener('click', () => {
    if (animation) return stop();
    cursor = scrub.valueAsNumber >= frames.length - 1 ? 0 : scrub.valueAsNumber;
    last = performance.now();
    play.textContent = '暂停';
    animation = requestAnimationFrame(animate);
  }, { signal });
  signal.addEventListener('abort', stop, { once: true });
  scrub.addEventListener('input', () => { stop(); show(scrub.valueAsNumber); }, { signal });
  exportButton.addEventListener('click', () => {
    const record = keyRecording(configuration, edges, outcome, frames.at(-1).timeMs);
    const url = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${configuration.track}-${configuration.kart}-keys.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, { signal });
  return {
    begin(initial, settings) {
      stop();
      frames = [initial];
      edges = [];
      configuration = settings;
      panel.hidden = true;
      panel.open = false;
    },
    edges(time, events) {
      for (const { action, down } of events) edges.push([time, action, Number(down)]);
    },
    record(frame) {
      frames.push(frame);
    },
    finish(result, open = false) {
      if (frames.length < 2) return;
      outcome = result;
      scrub.max = frames.length - 1;
      scrub.value = scrub.max;
      const passages = [];
      let start = frames[0];
      for (const frame of frames) {
        if (frame.section === start.section && frame.lap === start.lap) continue;
        passages.push('圈 ' + start.lap + ' · 段 ' + start.section + ' · ' +
          seconds(frame.timeMs - start.timeMs));
        start = frame;
      }
      segments.textContent = passages.join('\n');
      panel.hidden = false;
      panel.open = open;
      show(frames.length - 1);
    },
  };
}
