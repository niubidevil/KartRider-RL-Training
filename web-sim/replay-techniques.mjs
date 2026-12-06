import { setImmediate } from 'node:timers/promises';
import { requireSelection } from './race-catalog.mjs';
import { checkRaceConfiguration, legacyPhysics } from './recording-format.mjs';
import { recordingProtocol, raceProtocol, protocolDifferences } from './protocol.mjs';
import { techniqueFields } from './technique-metrics.mjs';
import { keyReplay } from './recording.mjs';
import { standardScenario } from './race-scenarios.mjs';

export async function analyzeReplay(record, { csv = false, cancelled = () => false } = {}) {
  const config = record.configuration;
  const selection = requireSelection(config);
  checkRaceConfiguration(record, selection);
  const declared = recordingProtocol(record);
  const physics = declared.definition?.physics ?? legacyPhysics;
  const [{ createRace }, { loadNodeRoad }, { loadVehicleProfile }] = await Promise.all([
    import('./kartsim.mjs'), import('./load-node.mjs'), import('./vehicle-profile.mjs'),
  ]);
  const vehicleData = await loadVehicleProfile(selection.kart, { physics, expectedHash: selection.kartHash });
  const race = await createRace(await loadNodeRoad(selection.track), selection.kart, { ...config, physics, vehicleData });
  try {
    if (declared.definition && protocolDifferences(declared, raceProtocol(selection, vehicleData, race)).length) {
      throw new RangeError('本机无法复现这局的比赛协议。');
    }
    const replay = keyReplay(race, record);
    const chunks = csv ? [[['timeMs', ...techniqueFields].join(',') + '\n']] : null;
    const monitor = race.monitorTechniques(csv ? (ms, values) => {
      const row = [ms, ...values.map(value => typeof value === 'number' ? Number(value.toFixed(4)) : value)];
      chunks.at(-1).push(row.join(',') + '\n');
    } : undefined, !record.scenario || record.scenario === standardScenario.id);
    let state = race.state();
    while (!replay.done(state)) {
      state = replay.step(state);
      if (state.ticks % 512 === 0) {
        await setImmediate();
        if (cancelled()) return null;
        if (csv) chunks.push([]);
      }
    }
    if (state.timeMs !== record.durationMs || (record.outcome === 'finished' && !state.finished)) {
      throw new RangeError('回放的结束时间或完赛状态与记录不一致。');
    }
    return csv ? chunks.map(chunk => chunk.join('')).join('') : monitor.result();
  } finally {
    race.dispose();
  }
}
