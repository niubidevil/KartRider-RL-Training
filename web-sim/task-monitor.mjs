import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { publishedFile, publishedState, recordFile } from './publication.mjs';
import { recordFrameMs } from './recording-format.mjs';

// A report can contain thousands of trajectory points. Keep only the task-card fields between polls.
const reportCache = new Map();
function savedRace(directory, publication, generation) {
  const file = publishedFile(directory, 'evaluation.json', publication, generation);
  const cached = reportCache.get(file);
  if (cached && generation !== 'legacy') return cached.race;
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.race;
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const official = report.standard?.candidate ?? report.candidate?.find(row => row.scenario === 'standard-v1');
  const race = official ? {
    generation, steps: report.steps, elapsedSeconds: report.config?.updateSeconds, publishedAt: report.publishedAt,
    outcome: official.outcome, timeMs: official.timeMs, crashes: official.crashes, distance: official.distance,
    lap: official.lap, section: official.section, raceRecord: official.raceRecord,
    endNitro: official.endNitro, endGauge: official.endGauge, final500Ms: official.final500Ms,
    ...(official.techniques ? { techniques: official.techniques } : {}),
    finishAware: report.config?.policyProtocol?.definition?.observation?.includes('finish-distance') ?? null,
  } : null;
  reportCache.set(file, { race, mtimeMs: stat.mtimeMs, size: stat.size });
  return race;
}

export function officialRaces(directory, publication = publishedState(directory)) {
  return (publication?.generations ?? ['legacy']).map(generation => savedRace(directory, publication, generation)).filter(Boolean);
}

export function summarizeRaces(races) {
  let best = null;
  let farthest = null;
  for (const race of races) {
    if (race.outcome === 'finished') {
      if (Number.isFinite(race.timeMs) && (!best || race.timeMs < best.timeMs)) best = race;
    } else if (Number.isFinite(race.distance) && (!farthest || race.distance >= farthest.distance)) {
      farthest = race;
    }
  }
  return { best, farthest, last: races.at(-1) ?? null, recent: races.slice(-10) };
}

export function bestOfficial(directory, publication = publishedState(directory)) {
  return publication?.fastest ?? summarizeRaces(officialRaces(directory, publication)).best;
}

export function taskPace(job, updates, start) {
  const stage = job.resume || job.derivedFrom || job.imported || job.parent ? 2 : 1;
  const last = updates.at(-1);
  if (!last) return { stage, pace: {} };
  const elapsedSeconds = last.elapsedSeconds ?? last.trainingElapsedSeconds ?? last.sessionSeconds;
  const physical = last.totalPhysicalSteps ?? (updates.every(row => Number.isFinite(row.physicalSteps))
    ? updates.reduce((sum, row) => sum + row.physicalSteps, 0) : null);
  const speedup = last.samples > 0 && Number.isFinite(last.physicalSteps) && last.stepsPerSecond > 0
    ? last.physicalSteps * recordFrameMs / 1000 * last.stepsPerSecond / last.samples : null;
  const updatedAt = last.updatedAt ?? (Number.isFinite(start) && Number.isFinite(last.sessionSeconds)
    ? start + 1000 * last.sessionSeconds : null);
  const steps = last.steps - (job.startSteps ?? 0);
  const secondsPerStep = steps > 0 && elapsedSeconds > 0 ? elapsedSeconds / steps :
    last.stepsPerSecond > 0 ? 1 / last.stepsPerSecond : null;
  const next = [];
  const interval = job.fastestOnly ? job.settings?.nSteps * 20 : job.settings?.evaluationInterval;
  if (interval > 0 && secondsPerStep != null) next.push((interval - steps % interval) * secondsPerStep);
  if (!job.trainingSeconds && !job.targetRaces && !job.fixedInterval && !job.automatic &&
      job.steps > 0 && secondsPerStep != null) next.push(Math.max(0, job.steps - steps) * secondsPerStep);
  if (job.trainingSeconds && Number.isFinite(elapsedSeconds)) next.push(Math.max(0, job.trainingSeconds - elapsedSeconds));
  if (job.targetRaces && last.completedRaces > 0 && Number.isFinite(elapsedSeconds)) {
    const completed = job.automatic ? last.segmentProgress : last.completedRaces;
    if (Number.isFinite(completed)) next.push(Math.max(0, job.targetRaces - completed) * elapsedSeconds / last.completedRaces);
  }
  return { stage, pace: { elapsedSeconds, updatedAt, speedup,
    drivenHours: physical == null ? null : physical * recordFrameMs / 3_600_000,
    nextRaceAt: updatedAt != null && next.length ? updatedAt + 1000 * Math.min(...next) : null } };
}

export function taskMonitor(directory, publication = publishedState(directory), omitted = () => false) {
  const summary = summarizeRaces(officialRaces(directory, publication));
  const withReplay = race => {
    if (!race) return null;
    const name = race.raceRecord;
    const file = /^eval-(?:\d{12}-)?\d{3}(?:-[a-f0-9]{8})?$/.test(name ?? '') ? recordFile(directory, name) : null;
    return { ...race, recordAvailable: Boolean(file && existsSync(file) && !omitted('local~' + basename(directory) + '~' + name)),
      canRetest: existsSync(publishedFile(directory, 'policy.zip', publication, race.generation)) &&
        existsSync(publishedFile(directory, 'policy.json', publication, race.generation)) };
  };
  const best = publication?.fastest ?? summary.best;
  const driver = best?.generation ?? publication?.latest ?? 'legacy';
  return { ...summary, best: withReplay(summary.best), last: withReplay(summary.last), farthest: withReplay(summary.farthest),
    finishAware: summary.last?.finishAware ?? null,
    driverReady: existsSync(publishedFile(directory, 'policy.json', publication, driver)) &&
      existsSync(publishedFile(directory, 'policy.onnx', publication, driver)),
    exports: {
      best: Boolean(best && existsSync(publishedFile(directory, 'checkpoint.zip', publication, best.generation))),
      last: existsSync(join(directory, 'checkpoint.zip')) || existsSync(publishedFile(directory, 'checkpoint.zip', publication)),
    } };
}
