import { InferenceSession, Tensor, env } from 'onnxruntime-web/wasm';
import { kartId, trackId } from './kartsim.mjs';

env.wasm.numThreads = 1;
env.wasm.wasmPaths = '/api/ort/';

export async function loadPolicy(base, expectedTrack = trackId, expectedKart = kartId, expected = {}) {
  const response = await fetch(base + '/policy.json');
  if (!response.ok) throw new Error('模型的运行参数不可用。');
  const metadata = await response.json();
  const full = metadata.format === 'ppkdc-full-v1';
  if ((!full && metadata.format !== 'ppkdc-speed-v1') || metadata.track !== expectedTrack || metadata.kart !== expectedKart) {
    throw new Error('模型与当前赛道或车辆不兼容。');
  }
  for (const key of ['gameRevision', 'trackHash', 'kartHash', 'raceMode', 'laps']) {
    if (expected[key] && metadata[key] && expected[key] !== metadata[key]) throw new Error('模型所用的版本或图车内容与当前环境不一致。');
  }
  const session = await InferenceSession.create(base + '/policy.onnx', { executionProviders: ['wasm'] });
  async function predict(observation) {
    const tensor = new Tensor('float32', Float32Array.from(observation), [1, full ? 12 : 4]);
    const { logits } = await session.run({ observation: tensor });
    const scores = Array.from(logits.data);
    const action = scores.indexOf(Math.max(...scores));
    return { action, scores };
  }
  try {
    for (const probe of metadata.probes) {
      const { action, scores } = await predict(probe.input);
      if (action !== probe.action || scores.length !== probe.logits.length ||
          scores.some((value, index) => Math.abs(value - probe.logits[index]) > 0.00001)) {
        throw new Error('浏览器策略输出与 PyTorch 校验样本不一致。');
      }
    }
  } catch (error) {
    await session.release();
    throw error;
  }
  return {
    metadata,
    async action(race, cruise) {
      return (await predict(full ? race.fullObservation() : race.observation(cruise))).action;
    },
    drive(race, action, cruise) {
      return full ? race.step(metadata.actions[action]) : race.followCourse(metadata.offsets[action], cruise);
    },
    async step(race, cruise) {
      const { action } = await predict(full ? race.fullObservation() : race.observation(cruise));
      let state = race.state();
      for (let tick = 0; tick < metadata.ticksPerAction && !state.finished; tick += 1) {
        state = full ? race.step(metadata.actions[action]) : race.followCourse(metadata.offsets[action], cruise);
      }
      return state;
    },
    release: () => session.release(),
  };
}
