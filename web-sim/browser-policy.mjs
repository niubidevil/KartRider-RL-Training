import { InferenceSession, Tensor, env } from 'onnxruntime-web/wasm';
import { kartId, trackId } from './kartsim.mjs';
import { observationFields } from './observations.mjs';

env.wasm.numThreads = 1;
env.wasm.wasmPaths = '/api/ort/';

export async function loadPolicy(base, expectedTrack = trackId, expectedKart = kartId, expected = {}, requestedGeneration) {
  const response = await fetch(base + '/policy.json' + (requestedGeneration ? '?generation=' + encodeURIComponent(requestedGeneration) : ''));
  if (!response.ok) throw new Error('模型的运行参数不可用。');
  const metadata = await response.json();
  const full = ['ppkdc-full-v1', 'ppkdc-full-v2'].includes(metadata.format);
  if ((!full && metadata.format !== 'ppkdc-speed-v1') || metadata.track !== expectedTrack || metadata.kart !== expectedKart) {
    throw new Error('模型与当前赛道或车辆不兼容。');
  }
  for (const key of ['gameRevision', 'trackHash', 'kartHash', 'raceMode', 'laps']) {
    if (expected[key] && metadata[key] && expected[key] !== metadata[key]) throw new Error('模型所用的版本或图车内容与当前环境不一致。');
  }
  const dimensions = metadata.observationSize ?? (full ? 12 : 4);
  const heads = metadata.actionHeads;
  const detailedSettings = { extendedObservation: true, detailedObservation: true };
  const technique = full && dimensions === observationFields(true, { ...detailedSettings, techniqueObservation: true }).length;
  const detailed = technique || (full && dimensions === observationFields(true, detailedSettings).length);
  if (!(full ? dimensions === 12 || dimensions === 27 || detailed : dimensions === 4) ||
      (heads && (!full || JSON.stringify(heads) !== '[4,3,2,2,2]'))) throw new Error('模型的观察或动作头不受支持。');
  const generation = response.headers.get('X-PPKDC-Publication');
  const source = base + '/policy.onnx' + (generation ? '?generation=' + encodeURIComponent(generation) : '');
  let model = source;
  if (metadata.bundleVersion === 1) {
    const binary = await fetch(source);
    if (!binary.ok) throw new Error('找不到相应封存的 ONNX 模型。');
    model = new Uint8Array(await binary.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', model));
    const actual = Array.from(digest, item => item.toString(16).padStart(2, '0')).join('');
    if (actual !== metadata.onnxSha256) throw new Error('ONNX 文件与封存声明不一致。');
  }
  const session = await InferenceSession.create(model, { executionProviders: ['wasm'] });
  async function predict(observation) {
    const tensor = new Tensor('float32', Float32Array.from(observation), [1, dimensions]);
    const { logits } = await session.run({ observation: tensor });
    const scores = Array.from(logits.data);
    const best = values => values.indexOf(Math.max(...values));
    let offset = 0;
    const action = heads ? heads.map(count => {
      const selected = best(scores.slice(offset, offset + count));
      offset += count;
      return selected;
    }) : best(scores);
    return { action, scores };
  }
  try {
    for (const probe of metadata.probes) {
      const { action, scores } = await predict(probe.input);
      if (JSON.stringify(action) !== JSON.stringify(probe.action) || scores.length !== probe.logits.length ||
          scores.some((value, index) => Math.abs(value - probe.logits[index]) > 0.00001)) {
        throw new Error('浏览器策略输出与 PyTorch 校验样本不一致。');
      }
    }
  } catch (error) {
    await session.release();
    throw error;
  }
  const observationOf = (race, cruise) => full ? race.fullObservation(dimensions > 12, detailed, metadata.ticksPerAction, technique)
    : race.observation(cruise);
  function drive(race, action, cruise) {
    if (!full) return race.followCourse(metadata.offsets[action], cruise);
    if (!heads) return race.step(metadata.actions[action]);
    const [steer, pedals, drift, boost, instant] = action;
    return race.step(steer | [0, 4, 8][pedals] | drift * 16 | boost * 32 | instant * 64);
  }
  return {
    metadata,
    async action(race, cruise) {
      return (await predict(observationOf(race, cruise))).action;
    },
    drive,
    async step(race, cruise) {
      const { action } = await predict(observationOf(race, cruise));
      let state = race.state();
      for (let tick = 0; tick < metadata.ticksPerAction && !state.finished; tick += 1) {
        state = drive(race, action, cruise);
      }
      return state;
    },
    release: () => session.release(),
  };
}
