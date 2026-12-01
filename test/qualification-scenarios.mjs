import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { debugScenarios, qualificationScenarios, standardScenario } from '../web-sim/race-scenarios.mjs';
import { publishedFile, recordFile } from '../web-sim/publication.mjs';

const directory = process.argv[2];
const report = JSON.parse(await readFile(publishedFile(directory, 'evaluation.json'), 'utf8'));
const summaries = {};
const planned = qualificationScenarios.map(item => item.id);
for (const driver of ['candidate', 'baseline']) {
  const results = report[driver];
  assert.deepEqual(results.map(item => item.scenario), planned);
  assert.equal(new Set(results.map(item => item.startHash)).size, 20);
  assert.equal(new Set(results.map(item => item.trajectoryHash)).size, 20);
  assert.deepEqual(report.debug[driver].map(item => item.scenario), debugScenarios.map(item => item.id));
  assert.equal(report.standard[driver].scenario, standardScenario.id);
  assert.equal(report.standard[driver].handoverTick, 0);
  for (const item of [...results, ...report.debug[driver], report.standard[driver]]) {
    const record = JSON.parse(await readFile(recordFile(directory, item.raceRecord), 'utf8'));
    assert.equal(record.scenario, item.scenario);
    assert.equal(record.durationMs, item.physicalSteps * 16);
  }
  summaries[driver] = { scenes: results.length, finished: results.filter(item => item.outcome === 'finished').length,
    decisions: results.reduce((sum, item) => sum + item.decisions, 0),
    physicalSteps: results.reduce((sum, item) => sum + item.physicalSteps, 0) };
}
assert.deepEqual(report.candidate.map(item => item.startHash), report.baseline.map(item => item.startHash));
console.log(JSON.stringify({ ...report.evaluationPlan, ...summaries }));
