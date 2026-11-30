import { pinnedGameRevision } from './recording-format.mjs';
import { trackById } from './race-catalog.mjs';
import { trackIdentity } from './resource-state.mjs';

export function buildStandings(runs, jobs, activeRevision, imported = [], removed = () => false) {
  const groups = new Map();
  const trackStats = {};
  function add(spec, race, run, recordId) {
    if (removed(recordId) || race.outcome !== 'finished' || !Number.isFinite(race.timeMs)) return;
    const track = spec.track ?? 'village_R01';
    const kart = spec.kart ?? 373;
    const gameRevision = spec.gameRevision ?? pinnedGameRevision;
    const laps = race.laps ?? spec.laps ?? null;
    const raceMode = race.raceMode ?? spec.raceMode ?? null;
    const trackHash = race.trackHash ?? spec.trackHash ?? null;
    const key = JSON.stringify([gameRevision, track, trackHash, raceMode, laps]);
    const best = { track, kart, gameRevision, trackHash, laps, raceMode, time: race.timeMs,
      run, recordId, source: race.source };
    if (!groups.has(key) || groups.get(key).time > best.time) groups.set(key, best);
    if (gameRevision !== activeRevision) return;
    const installed = trackById(track);
    if (trackHash && (!installed || trackIdentity(installed) !== trackHash)) return;
    const local = trackStats[track] ??= {};
    if (local.time === undefined || best.time < local.time) Object.assign(local, best);
  }
  for (const run of runs) {
    run.candidate.forEach((race, index) => {
      const id = race.raceRecord ? 'local~' + run.name + '~' + race.raceRecord
        : run.hasKeys ? 'legacy~' + run.name + '~' + index : undefined;
      add(run.config, race, run.name, id);
    });
    for (const race of run.baseline) add(run.config, { ...race, source: '规则基线' }, run.name,
      race.raceRecord ? 'local~' + run.name + '~' + race.raceRecord : undefined);
  }
  for (const job of jobs) {
    if (job.bestEpisode) add(job, job.bestEpisode, job.name,
      job.bestEpisode.raceRecord ? 'local~' + job.name + '~' + job.bestEpisode.raceRecord : undefined);
    if ((job.gameRevision ?? pinnedGameRevision) === activeRevision) {
      const local = trackStats[job.track ?? 'village_R01'] ??= {};
      local.active ||= ['running', 'pausing', 'evaluating'].includes(job.status);
    }
  }
  for (const record of imported) {
    const source = record.id?.includes('~probe-') ? '阶段测跑' :
      ({ training: '训练采样', evaluation: '模型评估', baseline: '规则基线' })[record.stage] ?? '导入记录';
    add(record.configuration, { timeMs: record.timeMs, outcome: 'finished', source }, record.run, record.id);
  }
  return { trackStats, bestRaces: [...groups.values()].sort((a, b) => a.track.localeCompare(b.track) || a.time - b.time) };
}
