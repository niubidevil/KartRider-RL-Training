import { defaultSelection } from './race-catalog.mjs';

function median(times) {
  times.sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  return !times.length ? null
    : times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2;
}

export function summarizeRaces(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.outcome, (counts.get(row.outcome) ?? 0) + 1);
  const times = rows.filter(row => row.outcome === 'finished').map(row => row.timeMs);
  const medianMs = median(times);
  return {
    completed: times.length, total: rows.length, medianMs, fastestMs: times[0] ?? null,
    crashes: rows.reduce((total, row) => total + row.crashes, 0),
    outcomes: Object.fromEntries(counts),
  };
}

function sectionTimes(segments) {
  const times = new Map();
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (!Array.isArray(segment)) continue;
    const [lap, section, ms] = segment;
    if (!Number.isInteger(lap) || lap < 1 || !Number.isInteger(section) || !Number.isFinite(ms) || ms <= 0) continue;
    const key = `${lap}:${section}`;
    times.set(key, (times.get(key) ?? 0) + ms);
  }
  return times;
}

export function slowerSections(baseline, candidate) {
  const controls = new Map(baseline.filter(row => row.outcome === 'finished' && Number.isFinite(row.cruise))
    .map(row => [row.cruise, row]));
  const differences = new Map();
  for (const row of candidate) {
    const control = controls.get(row.cruise);
    if (!control || row.outcome !== 'finished') continue;
    const expected = sectionTimes(control.segments);
    for (const [key, time] of sectionTimes(row.segments)) {
      if (!expected.has(key)) continue;
      if (!differences.has(key)) differences.set(key, []);
      differences.get(key).push(time - expected.get(key));
    }
  }
  return [...differences].map(([key, times]) => {
    const [lap, section] = key.split(':').map(Number);
    return { lap, section, medianDeltaMs: median(times), pairedRaces: times.length };
  }).filter(row => row.medianDeltaMs > 0).sort((a, b) => b.medianDeltaMs - a.medianDeltaMs).slice(0, 3);
}

const holdout = Array.from({ length: 24 }, (_, index) => index + 137)
  .filter(speed => ![142, 148, 152, 158].includes(speed));

export function championsByProtocol(runs) {
  const qualifying = runs.filter(run => {
    const baseline = summarizeRaces(run.baseline);
    const candidate = summarizeRaces(run.candidate);
    const kart = run.config?.kart ?? defaultSelection.kart;
    const allowed = new RegExp(`^kart${kart}-(?:speed-offset|full-input)-v1(?:-grade[0-9]-ticks(?:[1-9]|[1-5][0-9]|6[0-4])-instant[01]-start[01]-nitro[01])?$`);
    return allowed.test(run.protocol)
      && [run.baseline, run.candidate].every(rows => rows.length === holdout.length
        && rows.every((row, index) => row.cruise === holdout[index]))
      && candidate.completed >= baseline.completed && candidate.completed >= 19
      && candidate.crashes <= baseline.crashes && candidate.medianMs <= baseline.medianMs - 250;
  }).map(run => ({ name: run.name, steps: run.steps, protocol: run.protocol, ...summarizeRaces(run.candidate) }));
  const ranked = qualifying.sort((a, b) => b.completed - a.completed || a.crashes - b.crashes
    || a.medianMs - b.medianMs || (a.steps ?? Infinity) - (b.steps ?? Infinity)
    || a.name.localeCompare(b.name));
  const groups = {};
  for (const run of ranked) groups[run.protocol] ??= run;
  return groups;
}

export function rankedChampion(runs) {
  const groups = Object.values(championsByProtocol(runs));
  return groups.find(run => run.protocol.endsWith('speed-offset-v1')) ??
    groups.find(run => run.protocol.endsWith('full-input-v1')) ??
    runs.map(run => groups.find(group => group.protocol === run.protocol)).find(Boolean) ?? null;
}
