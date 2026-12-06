import { requireSelection } from './race-catalog.mjs';
import { prepareTrackRuntime } from './prepare-track-runtime.mjs';
import { registerGameImports } from './game-version.mjs';
import { legacyPhysics } from './recording-format.mjs';
import { policyProtocol, raceProtocol } from './protocol.mjs';
import { launchScenario, requireScenario, standardScenario } from './race-scenarios.mjs';
import { pairedQualification } from './paired-qualification.mjs';

export async function simulationFactory(trackId, kartId, options = {}) {
  const selection = requireSelection({ track: trackId, kart: kartId });
  const { track, kart, trackHash, kartHash, raceMode } = selection;
  await prepareTrackRuntime();
  registerGameImports();
  const [{ createRace }, { loadNodeRoad }, { loadVehicleProfile }] = await Promise.all([
    import('./kartsim.mjs'), import('./load-node.mjs'), import('./vehicle-profile.mjs'),
  ]);
  const vehicleData = await loadVehicleProfile(kart, { physics: options.physics ?? legacyPhysics, expectedHash: kartHash });
  const road = await loadNodeRoad(track);
  return async function open() {
    const race = await createRace(road, kart, { ...options, vehicleData });
    const raceIdentity = raceProtocol(selection, vehicleData, race);
    const policies = [false, true].map(full => policyProtocol(raceIdentity.id, full, options));
    return {
      dispose: () => race.dispose(),
      async request(message) {
        const { cruise, operation } = message;
        if (!Number.isFinite(cruise) || cruise < 80 || cruise > 200) throw new RangeError('无效训练速度。');
        if (operation === 'qualify') {
          return { verdict: pairedQualification(message.candidate, message.control, race.lapTarget, message.marginMs) };
        }
        if (operation === 'analysis') return { techniques: race.techniques?.collect ? race.techniques.result() : null };
        const edges = message.capture ? [] : undefined;
        race.onEdges = edges ? (time, values) => edges.push(...values.map(e => [time, e.action, Number(e.down)])) : undefined;
        if (operation === 'demo') {
          const { replayKeys } = await import('./recording.mjs');
          const { configuration } = message.recording;
          if (configuration.track !== track || configuration.kart !== kart || configuration.engineGrade !== race.engineGrade) {
            throw new RangeError('参考按键与当前图车或引擎等级不一致。');
          }
          race.reset();
          const frames = [];
          const state = replayKeys(race, message.recording, (mask, _, frame) => {
            if (frame.crashes) return false;
            frames.push([race.fullObservation(), mask]);
          });
          return { frames, state };
        }
        if (operation === 'reset') {
          const scenario = message.scenario === undefined ? null : requireScenario(message.scenario);
          if (scenario && message.practice) throw new RangeError('正式赛测须从正式起点出发。');
          race.reset(message.practice);
          if (message.capture) race.monitorTechniques(undefined, !scenario || scenario.id === standardScenario.id);
          if (scenario) launchScenario(race, scenario);
        } else if (operation === 'step' || operation === 'drive') {
          const { ticks, offset, pressed } = message;
          if (!Number.isInteger(ticks) || ticks < 1 || ticks > 64 ||
              (operation === 'step' && (!Number.isFinite(offset) || Math.abs(offset) > 50))) {
            throw new RangeError('无效仿真步数或训练速度。');
          }
          for (let tick = 0; tick < ticks && !race.finished; tick += 1) {
            if (operation === 'drive') race.step(pressed);
            else race.followCourse(offset, cruise);
          }
        } else {
          throw new RangeError('未知仿真操作。');
        }
        const full = message.full === true;
        const observation = full ? race.fullObservation(options.extendedObservation, options.detailedObservation, options.fullTicks)
          : race.observation(cruise);
        return { state: race.state(), observation, telemetry: { ...race.telemetry },
          ...(message.capture ? { resources: { endNitro: race.kart.state.nitro, endGauge: race.kart.mainGaugeRatio() } } : {}),
          lapTarget: race.lapTarget, raceMode, trackHash, kartHash, edges,
          ...(operation === 'reset' ? { raceProtocol: raceIdentity, policyProtocol: policies[Number(full)] } : {}),
        };
      },
    };
  };
}
