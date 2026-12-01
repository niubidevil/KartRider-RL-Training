import { defaultSelection } from './race-catalog.mjs';
import { median, pairedQualification, qualifier } from './paired-qualification.mjs';
import { readProtocol } from './protocol.mjs';
import { scenarioVersion } from './race-scenarios.mjs';
import scenarioDefinition from './race-scenarios.json' with { type: 'json' };
import { createHash } from 'node:crypto';

const scenarioHash = createHash('sha256').update(JSON.stringify(scenarioDefinition, (_key, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex');

export function summarizeRaces(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.outcome, (counts.get(row.outcome) ?? 0) + 1);
  const times = rows.filter(row => row.outcome === 'finished').map(row => row.timeMs);
  const medianMs = median(times);
  return {
    completed: times.length, total: rows.length, medianMs, fastestMs: times.length ? Math.min(...times) : null,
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
  const controls = new Map(baseline.filter(row => row.outcome === 'finished' && (row.scenario || Number.isFinite(row.cruise)))
    .map(row => [row.scenario ?? row.cruise, row]));
  const differences = new Map();
  for (const row of candidate) {
    const control = controls.get(row.scenario ?? row.cruise);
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

export function pairedRanking(runs) {
  const decisions = new Map();
  const groups = {};
  const recent = new Map();
  const ordered = runs.flatMap(run => run.stable ? [run.stable, run] : [run]).filter(run => run.evaluationPlan).sort((a, b) =>
    (a.publishedAt ?? 0) - (b.publishedAt ?? 0) || a.name.localeCompare(b.name));
  for (const run of ordered) {
    let protocol;
    try {
      protocol = readProtocol('evaluation', run.evaluationProtocol);
      const race = readProtocol('race', run.raceProtocol);
      const policy = readProtocol('policy', run.policyProtocol);
      if (protocol.definition.raceId !== race.id || protocol.definition.policyId !== policy.id ||
          policy.definition.raceId !== race.id || protocol.definition.scenarioSetHash !== run.evaluationPlan.scenarioSetHash ||
          protocol.definition.scenarioSetHash !== scenarioHash ||
          run.evaluationPlan.version !== scenarioVersion || protocol.definition.scoringRule !== qualifier ||
          !['gameRevision', 'track', 'trackHash', 'kart', 'kartHash', 'laps', 'raceMode']
            .every(key => race.definition[key] === run.config?.[key])) throw new TypeError('评估协议与配置不符。');
    } catch {
      decisions.set(run.name, { accepted: false, issues: ['invalid-protocol'] });
      continue;
    }
    const previous = recent.get(protocol.id);
    const decision = pairedQualification(run.candidate, previous?.candidate ?? run.baseline,
      run.config.laps, protocol.definition.marginMs);
    decisions.set(run.name, { ...decision, controlRun: previous?.name ?? null, protocol: protocol.id });
    if (decision.accepted) {
      recent.set(protocol.id, run);
      groups[protocol.id] = { name: run.name, steps: run.steps, protocol: protocol.id, qualification: scenarioVersion,
        generation: run.generation, controlRun: previous?.name ?? null, improvementMs: decision.improvementMs,
        ...summarizeRaces(run.candidate) };
    }
  }
  return { decisions, groups };
}

export function championsByProtocol(runs, paired = pairedRanking(runs)) {
  const qualifying = runs.filter(run => {
    if (run.evaluationPlan) return false;
    const baseline = summarizeRaces(run.baseline);
    const candidate = summarizeRaces(run.candidate);
    const kart = run.config?.kart ?? defaultSelection.kart;
    const allowed = new RegExp(`^kart${kart}-(?:speed-offset|full-input)-v1(?:-grade[0-9]-ticks(?:[1-9]|[1-5][0-9]|6[0-4])-instant[01]-start[01]-nitro[01])?$`);
    return allowed.test(run.protocol)
      && [run.baseline, run.candidate].every(rows => rows.length === holdout.length
        && rows.every((row, index) => row.cruise === holdout[index]))
      && candidate.completed >= 19 && candidate.medianMs < baseline.medianMs;
  }).map(run => ({ name: run.name, steps: run.steps, protocol: run.protocol, ...summarizeRaces(run.candidate) }));
  const ranked = qualifying.sort((a, b) => a.medianMs - b.medianMs || (a.steps ?? Infinity) - (b.steps ?? Infinity)
    || a.name.localeCompare(b.name));
  const groups = { ...paired.groups };
  for (const run of ranked) groups[run.protocol] ??= run;
  return groups;
}

export function rankedChampion(runs, paired) {
  const groups = Object.values(championsByProtocol(runs, paired));
  return groups.sort((a, b) => Number(Boolean(b.qualification)) - Number(Boolean(a.qualification)) ||
    a.medianMs - b.medianMs || a.name.localeCompare(b.name))[0] ?? null;
}
