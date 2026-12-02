import { checkRaceConfiguration, keyRecording, legacyPhysics, pinnedGameRevision, validateRecording } from './recording-format.mjs';
import { recordingProtocol, raceProtocol, protocolDifferences } from './protocol.mjs';
import { requireSelection } from './race-catalog.mjs';
import { hashValue } from './resource-state.mjs';
import { loadVehicleProfile } from './vehicle-profile.mjs';

const referenceEdges = '498f200a395864a477f152f9a9e2aa0c296fd90b2f8b7241ecc5d8ad212c7850';

export async function prepareRaceImport(input) {
  if (input?.format !== undefined && input.format !== 'ppkdc-key-edges-v1') throw new TypeError('未知按键记录格式。');
  const duration = validateRecording(input);
  const config = input.configuration;
  const declared = recordingProtocol(input);
  const matchesReference = input.edges.length === 2666 && hashValue(JSON.stringify(input.edges)) === referenceEdges;
  if (matchesReference) {
    if (config.gameRevision !== pinnedGameRevision || config.track !== 'village_R01' ||
        config.kart !== 1587 || config.engineGrade !== 9 || config.controlMs !== 16 ||
        config.startBoost === false || config.nitroInventory === false || duration !== 92320) {
      throw new RangeError('参考按键的图车、版本或发车配置已变化。');
    }
    const selection = requireSelection(config);
    checkRaceConfiguration(input, selection);
    const profile = await loadVehicleProfile(config.kart, { expectedHash: selection.kartHash });
    const settings = { engineGrade: profile.engineGrade, startBoost: true, nitroInventory: true };
    const protocol = raceProtocol(selection, profile, settings);
    if (declared.definition && declared.id !== protocol.id) throw new RangeError('参考按键的物理协议已变化。');
    return {
      ...keyRecording({ ...selection, ...settings, controlMs: config.controlMs, assetName: config.assetName },
        input.edges, 'finished', duration),
      raceProtocol: protocol, importInfo: { source: 'kartsim-train-reference', timing: 'scheduled-go-v1' },
      stage: 'reference', crashes: 0, completedLaps: 2, section: 0,
    };
  }
  if (declared.definition) {
    const selection = requireSelection(config);
    checkRaceConfiguration(input, selection);
    const profile = await loadVehicleProfile(config.kart, { physics: declared.definition.physics, expectedHash: selection.kartHash });
    const differences = protocolDifferences(declared, raceProtocol(selection, profile, config));
    if (differences.length) throw new RangeError('本机无法执行记录协议 · ' + differences.join('、'));
  }
  if (input.format === undefined || input.importInfo?.source === 'unknown') {
    return { ...input, outcome: 'unverified', importInfo: { source: 'unknown', timing: 'fixed-ticks-v1' } };
  }
  if (input.importInfo?.source === 'kartsim-train-reference') throw new TypeError('参考按键散列不符。');
  return { ...input, verified: undefined };
}

export async function verifyRaceImport(input) {
  const prepared = await prepareRaceImport(input);
  if (prepared.outcome !== 'finished' || prepared.configuration.practice ||
      (prepared.scenario && prepared.scenario !== 'standard-v1')) return prepared;
  const selection = requireSelection(prepared.configuration);
  checkRaceConfiguration(prepared, selection);
  const physics = recordingProtocol(prepared).definition?.physics ?? legacyPhysics;
  const [{ createRace }, { loadNodeRoad }, { replayKeys }] = await Promise.all([
    import('./kartsim.mjs'), import('./load-node.mjs'), import('./recording.mjs'),
  ]);
  const vehicleData = await loadVehicleProfile(selection.kart, { physics, expectedHash: selection.kartHash });
  const race = await createRace(await loadNodeRoad(selection.track), selection.kart,
    { ...prepared.configuration, physics, vehicleData });
  try {
    const state = replayKeys(race, prepared);
    if (!state.finished || state.timeMs !== prepared.durationMs || state.lap - 1 !== selection.laps) {
      return { ...prepared, outcome: 'unverified', verified: undefined };
    }
    return { ...prepared, configuration: { ...prepared.configuration, ...selection }, verified: true,
      completedLaps: state.lap - 1, crashes: state.crashes };
  } finally {
    race.dispose();
  }
}
