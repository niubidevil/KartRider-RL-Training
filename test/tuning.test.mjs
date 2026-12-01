import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createTuner } from '../web-sim/tuning.mjs';
import { rankedChampion, slowerSections, summarizeRaces } from '../web-sim/qualification.mjs';

test('advanced tuning changes one approved PPO setting and preserves the paired budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-tuning-setting-'));
  const registry = [];
  const tuner = createTuner(directory, {
    list: () => registry,
    start: (settings, name) => {
      registry.push({ ...settings, name, status: 'complete' });
      return { name };
    },
  }, { fetcher: async (_, options) => {
    const task = JSON.parse(JSON.parse(options.body).messages[1].content);
    assert.equal(task.parameter, 'gamma');
    return Response.json({ choices: [{ message: { content: '{"value":0.99,"hypothesis":"短程信用分配","evidence":"停滞"}' } }] });
  } });
  tuner.saveProvider({ id: 'mock', model: 'fixture', preset: 'openai', endpoint: 'http://127.0.0.1:10000/test',
    keyEnv: '', apiKey: '' });
  tuner.switchProvider('mock');
  await assert.rejects(tuner.suggest([], null, 256, undefined, 'crashPenalty'), /未开放/);
  const result = await tuner.suggest([], null, 256, undefined, 'gamma');
  tuner.approve(result.proposal.id);
  await tuner.advance([], null);
  await tuner.advance([], null);
  assert.equal(registry.length, 2);
  assert.equal(registry[0].settings.gamma, 0.995);
  assert.equal(registry[1].settings.gamma, 0.99);
  assert.deepEqual({ ...registry[1].settings, gamma: 0.995 }, registry[0].settings);
  assert.equal(registry[0].learningRate, registry[1].learningRate);
  assert.equal(registry[0].steps, registry[1].steps);
});

test('Go configuration keeps the temporary key out of metadata and carries a stable upstream session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-go-config-'));
  const sessions = [];
  const jobs = { list: () => [], start: () => assert.fail('Connection check dispatched a task') };
  const tuner = createTuner(directory, jobs, { fetcher: async (url, options) => {
    assert.equal(url, 'https://opencode.ai/inference/go/openai/v1/chat/completions');
    assert.equal(options.headers.authorization, 'Bearer fixture-secret');
    assert.equal(options.headers['user-agent'], 'PPKDC');
    sessions.push(options.headers['x-opencode-session']);
    return Response.json({ model: 'glm-5.3-flash', usage: { opencode: { billing_source: 'go' } },
      choices: [{ message: { content: '{"learningRate":0.0002,"hypothesis":"减少波动","evidence":"样例停滞"}' } }] });
  } });
  const config = { id: 'go-test', preset: 'opencode-go', model: 'glm-5.3-flash', keyEnv: 'PPKDC_GO_FIXTURE_KEY',
    endpoint: 'https://opencode.ai/inference/go/openai/v1/chat/completions', apiKey: 'fixture-secret' };
  assert.throws(() => tuner.saveProvider({ ...config, endpoint: 'https://example.com/chat' }), /完整地址/);
  assert.deepEqual(tuner.saveProvider(config), { id: config.id });
  assert.throws(() => tuner.saveProvider(config), /重新选择/);
  assert.equal(tuner.status().providers[0].sessionKey, true);
  assert.ok(!JSON.stringify(tuner.status()).includes(config.apiKey));
  assert.ok(!(await readFile(join(directory, 'providers.json'), 'utf8')).includes(config.apiKey));
  const first = await tuner.checkProvider(config.id);
  assert.deepEqual(first, { id: config.id, model: config.model, reportedModel: config.model, billingSource: 'go' });
  tuner.saveProvider({ ...config, profile: config.id, apiKey: '' });
  assert.deepEqual(await tuner.checkProvider(config.id), first);
  assert.ok(sessions[0]);
  assert.equal(sessions[0], sessions[1]);
  assert.equal(tuner.status().provider, '');
  assert.equal(tuner.status().auto.rounds, 0);
  assert.equal(createTuner(directory, jobs).status().providers[0].ready, false);
});

test('handoff discards the old provider, preserves the trial and dispatches fair matched tasks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-tuning-test-'));
  await writeFile(join(directory, 'providers.json'), JSON.stringify([
    { id: 'alpha', model: 'test-a', endpoint: 'http://127.0.0.1:10000/a' },
    { id: 'beta', model: 'test-b', endpoint: 'http://127.0.0.1:10000/b' },
  ]));
  const registry = [];
  const queue = {
    list: () => registry,
    start: (settings, name) => {
      registry.push({ ...settings, name, status: 'running' });
      return { name };
    },
  };
  const reply = learningRate => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({
      learningRate, hypothesis: '降低学习率', evidence: '减少训练波动',
    }) } }] }),
  });
  let releaseA;
  const tuner = createTuner(directory, queue, {
    fetcher: url => url.endsWith('/a') ? new Promise(resolve => { releaseA = resolve; })
      : Promise.resolve(reply(0.0002)),
  });
  tuner.switchProvider('alpha');
  const old = tuner.suggest([], null);
  tuner.switchProvider('beta');
  const target = { track: 'china_R11', kart: 1466 };
  const current = await tuner.suggest([], null, 256, target);
  releaseA(reply(0.0004));
  assert.deepEqual(await old, { discarded: true });
  assert.equal(current.proposal.provider, 'beta');
  tuner.approve(current.proposal.id);
  await tuner.advance([], null);
  assert.equal(registry.length, 1);
  tuner.switchProvider('alpha');
  tuner.setLearningRateLocked(true);
  const restored = createTuner(directory, queue);
  assert.equal(restored.status().learningRateLocked, true);
  await restored.advance([], null);
  assert.equal(registry.length, 1);
  registry[0].status = 'complete';
  await restored.advance([], null);
  assert.equal(registry.length, 2);
  for (const key of ['steps', 'seed', 'resume', 'qualification']) assert.equal(registry[0][key], registry[1][key]);
  for (const settings of registry) {
    assert.equal(settings.track, target.track);
    assert.equal(settings.kart, target.kart);
  }
  assert.notEqual(registry[0].learningRate, registry[1].learningRate);
  registry[1].status = 'complete';
  await restored.advance([], null);
  assert.equal(restored.status().pairs[0].done, true);
});

test('a manual lock discards an in-flight proposal and preserves the automatic budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-tuning-lock-'));
  await writeFile(join(directory, 'providers.json'), JSON.stringify([
    { id: 'alpha', model: 'test-a', endpoint: 'http://127.0.0.1:10000/a' },
  ]));
  let release;
  let requests = 0;
  const tuner = createTuner(directory, { list: () => [] }, {
    fetcher: () => new Promise(resolve => { release = resolve; requests += 1; }),
  });
  tuner.switchProvider('alpha');
  tuner.automatic(2, 256);
  const current = tuner.advance([], null);
  assert.equal(tuner.status().auto.rounds, 2);
  tuner.setLearningRateLocked(true);
  release({ ok: true });
  await current;
  assert.equal(tuner.status().proposal, null);
  assert.equal(tuner.status().requesting, false);
  assert.equal(tuner.status().auto.rounds, 2);
  await assert.rejects(tuner.suggest([], null), /人工锁定/);
  assert.throws(() => tuner.automatic(1, 256), /人工锁定/);
  await tuner.advance([], null);
  assert.equal(requests, 1);
  tuner.setLearningRateLocked(false);
  assert.equal(tuner.status().auto.rounds, 2);
});

test('automatic budget is committed with the approved experiment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-tuning-budget-'));
  await writeFile(join(directory, 'providers.json'), JSON.stringify([
    { id: 'alpha', model: 'test-a', endpoint: 'http://127.0.0.1:10000/a' },
  ]));
  const jobs = { list: () => [] };
  let release;
  const tuner = createTuner(directory, jobs, {
    fetcher: () => new Promise(resolve => { release = resolve; }),
  });
  tuner.switchProvider('alpha');
  tuner.automatic(2, 256);
  const current = tuner.advance([], null);
  const interrupted = createTuner(directory, jobs).status();
  assert.equal(interrupted.auto.rounds, 2);
  assert.equal(interrupted.pairs.length, 0);
  release({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({
    learningRate: 0.0002, hypothesis: '降低学习率', evidence: '减少训练波动',
  }) } }] }) });
  await current;
  const committed = createTuner(directory, jobs).status();
  assert.equal(committed.auto.rounds, 1);
  assert.equal(committed.pairs.length, 1);
  assert.equal(committed.pairs[0].proposal.steps, 256);
});

test('a provider timeout clears the request and leaves the scheduler available', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-tuning-timeout-'));
  await writeFile(join(directory, 'providers.json'), JSON.stringify([
    { id: 'alpha', model: 'test-a', endpoint: 'http://127.0.0.1:10000/a' },
  ]));
  const tuner = createTuner(directory, { list: () => [] }, {
    timeoutMs: 10,
    fetcher: (_url, { signal }) => setTimeout(10_000, null, { signal }),
  });
  tuner.switchProvider('alpha');
  tuner.automatic(1, 256);
  await tuner.advance([], null);
  const result = tuner.status();
  assert.equal(result.requesting, false);
  assert.equal(result.auto.rounds, 0);
  assert.equal(result.proposal, null);
  assert.equal(result.events.at(-1).event, 'scheduler-error');
});

test('champion promotion uses completion time among qualifying runs', () => {
  const speeds = Array.from({ length: 24 }, (_, index) => index + 137)
    .filter(speed => ![142, 148, 152, 158].includes(speed));
  const report = (name, timeMs, crashes) => ({
    name, protocol: 'kart373-speed-offset-v1',
    baseline: speeds.map(cruise => ({ cruise, timeMs: 210_000, outcome: 'finished', crashes: 0 })),
    candidate: speeds.map(cruise => ({ cruise, timeMs, outcome: 'finished', crashes })),
  });
  const result = rankedChampion([report('fast-dirty', 160_000, 1), report('clean', 200_000, 0)]);
  assert.equal(result.name, 'fast-dirty');
  assert.equal(result.completed, 20);
  const otherKart = { ...report('other-kart', 200_000, 0),
    protocol: 'kart1466-speed-offset-v1', config: { track: 'china_R11', kart: 1466 } };
  assert.equal(rankedChampion([otherKart]).name, 'other-kart');
  assert.equal(rankedChampion([{ ...otherKart, protocol: 'kart373-speed-offset-v1' }]), null);
});

test('slower section estimates use completed races paired by the same cruise setting', () => {
  const row = (cruise, outcome, duration, timeMs = 1000) => ({
    cruise, outcome, timeMs, crashes: 0, segments: [[0, 60, 99], [1, 7, duration]],
  });
  const baseline = [row(150, 'finished', 100), row(160, 'finished', 200), row(165, 'stalled', 500)];
  const candidate = [row(160, 'finished', 260), row(150, 'finished', 120), row(165, 'finished', 900),
    row(170, 'timeout', 5000), row(140, 'stalled', 3500)];
  assert.deepEqual(slowerSections(baseline, candidate), [{ lap: 1, section: 7, medianDeltaMs: 40, pairedRaces: 2 }]);
  assert.deepEqual(summarizeRaces(candidate).outcomes, { finished: 3, timeout: 1, stalled: 1 });
  assert.deepEqual(slowerSections(baseline, [row(150, 'finished', 60)]), []);
});
