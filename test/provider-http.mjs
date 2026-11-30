import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTuner } from '../web-sim/tuning.mjs';

const directory = await mkdtemp(join(tmpdir(), 'ppkdc-provider-probe-'));
const requests = [];
let proposal = { learningRate: 0.0002, hypothesis: '平滑更新', evidence: '样例对照出现碰撞且完赛率下降' };
const provider = createServer(async (request, response) => {
  const parts = [];
  for await (const chunk of request) parts.push(chunk);
  requests.push({ path: request.url, body: JSON.parse(Buffer.concat(parts)) });
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
    choices: [{ message: { content: JSON.stringify(proposal) } }],
  }));
});
try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  await writeFile(join(directory, 'providers.json'), JSON.stringify([
    { id: 'loopback', model: 'simulated-http-model', endpoint: `http://127.0.0.1:${provider.address().port}/v1/chat/completions` },
  ]));
  const jobs = { list: () => [], start: () => assert.fail('The check attempted to dispatch work') };
  const tuner = createTuner(directory, jobs);
  tuner.switchProvider('loopback');
  tuner.automatic(2, 256);
  tuner.setLearningRateLocked(true);
  const before = tuner.status();
  assert.deepEqual(await tuner.checkProvider('loopback'), { id: 'loopback', model: 'simulated-http-model' });
  assert.deepEqual(tuner.status(), before);
  assert.equal(requests[0].path, '/v1/chat/completions');
  assert.equal(requests[0].body.model, 'simulated-http-model');
  const exercise = JSON.parse(requests[0].body.messages.at(-1).content);
  assert.equal(exercise.recent[0].name, 'synthetic-check');
  assert.equal(exercise.recent[0].candidate.crashes, 1);
  assert.equal(exercise.recent[0].candidate.outcomes.stalled, 1);
  assert.equal(exercise.recent[0].slowerSections[0].pairedRaces, 1);
  assert.deepEqual(exercise.priorTrials, []);
  proposal = { ...proposal, learningRate: exercise.controlLearningRate };
  await assert.rejects(tuner.checkProvider('loopback'), /单变量检查/);
  assert.deepEqual(tuner.status(), before);

  tuner.setLearningRateLocked(false);
  proposal = { ...proposal, learningRate: 0.0002 };
  const [example] = exercise.recent;
  const result = await tuner.suggest([{
    name: 'fixture-run', hasPolicy: true, steps: example.steps, config: { learningRate: example.learningRate },
    baselineSummary: example.baseline, candidateSummary: example.candidate, slowerSections: example.slowerSections,
  }], null, 256);
  const submitted = JSON.parse(requests[2].body.messages.at(-1).content).recent[0];
  assert.deepEqual(submitted.candidate.outcomes, example.candidate.outcomes);
  assert.deepEqual(submitted.slowerSections, example.slowerSections);
  assert.ok(result.proposal);
  assert.equal(result.auto.rounds, before.auto.rounds);
  assert.deepEqual(result.pairs, []);
  console.log('Loopback HTTP validated the provider and forwarded failure counts and paired section times without dispatching work.');
} finally {
  await new Promise(resolve => provider.close(resolve));
  await rm(directory, { recursive: true });
}
