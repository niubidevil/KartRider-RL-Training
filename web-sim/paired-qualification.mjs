import { qualificationScenarios } from './race-scenarios.mjs';

export const qualifier = 'paired-finish-v1';
export const defaultMarginMs = 50;
const expected = qualificationScenarios.map(item => item.id);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function median(values) {
  const copy = [...values].sort((a, b) => a - b);
  const middle = Math.floor(copy.length / 2);
  if (!copy.length) return null;
  return copy.length % 2 ? copy[middle] : (copy[middle - 1] + copy[middle]) / 2;
}

function classify(rows, laps) {
  const seen = new Map();
  const starts = new Set();
  const traces = new Set();
  const invalid = [];
  const duplicate = [];
  const finished = new Map();
  for (const row of rows) {
    const id = row?.scenario;
    const time = row?.timeMs;
    if (!expected.includes(id) || !hash(row.startHash) || !hash(row.trajectoryHash) ||
        !Number.isSafeInteger(time) || time < 16 || time % 16 ||
        !Number.isSafeInteger(row.crashes) || row.crashes < 0 ||
        !['finished', 'stalled', 'timeout', 'incomplete'].includes(row.outcome) ||
        (row.outcome === 'finished' && row.lap !== laps + 1)) {
      invalid.push(id ?? null);
      continue;
    }
    if (seen.has(id) || starts.has(row.startHash) || traces.has(row.trajectoryHash)) {
      duplicate.push(id);
      continue;
    }
    seen.set(id, row);
    starts.add(row.startHash);
    traces.add(row.trajectoryHash);
    if (row.outcome === 'finished') finished.set(id, row);
  }
  const missing = expected.filter(id => !seen.has(id));
  return { seen, finished, missing, invalid, duplicate };
}

export function pairedQualification(candidate, base, laps, marginMs = defaultMarginMs) {
  const attempt = classify(candidate, laps);
  const control = classify(base, laps);
  const unmatchedStarts = expected.filter(id => attempt.seen.has(id) && control.seen.has(id) &&
    attempt.seen.get(id).startHash !== control.seen.get(id).startHash);
  const matched = expected.filter(id => attempt.finished.has(id) && control.finished.has(id) && !unmatchedStarts.includes(id));
  const pairs = matched.map(id => {
    const result = attempt.finished.get(id);
    const benchmark = control.finished.get(id);
    return { scenario: id, improvementMs: benchmark.timeMs - result.timeMs,
      collisionDelta: result.crashes - benchmark.crashes };
  });
  const improvementMs = median(pairs.map(pair => pair.improvementMs));
  const collisions = pairs.length ? pairs.reduce((sum, pair) => sum + pair.collisionDelta, 0) : null;
  const issues = [];
  if ([attempt, control].some(group => group.invalid.length || group.duplicate.length || group.missing.length) ||
      unmatchedStarts.length) issues.push('invalid-scenarios');
  if (attempt.finished.size < 19) issues.push('finish-quorum');
  if (attempt.finished.size < control.finished.size) issues.push('finish-regression');
  if (collisions > 0) issues.push('collision-regression');
  if (improvementMs === null || improvementMs <= 0 || improvementMs < marginMs) issues.push('speed-margin');
  const diagnostics = ({ missing, duplicate, invalid, seen, finished }) => ({
    missing, duplicate, invalid, effective: seen.size, finished: finished.size,
  });
  return { accepted: !issues.length, issues, marginMs, improvementMs, collisionDelta: collisions,
    candidate: diagnostics(attempt), control: diagnostics(control), unmatchedStarts, pairs,
    candidateOnlyFinished: [...attempt.finished.keys()].filter(id => !control.finished.has(id)),
    controlOnlyFinished: [...control.finished.keys()].filter(id => !attempt.finished.has(id)),
  };
}
