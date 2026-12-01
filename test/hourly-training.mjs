import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const area = await mkdtemp(resolve('.runtime', 'hourly-training-'));
const runs = join(area, 'runs');
const port = process.env.PPKDC_HOURLY_TEST_PORT ?? '8971';
const origin = `http://127.0.0.1:${port}`;
const python = process.env.PPKDC_PYTHON ?? resolve('.runtime', 'python', 'Scripts', 'python.exe');
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    PPKDC_PORT: port, PPKDC_STATE_DIR: join(area, 'jobs'),
    PPKDC_RUNS_DIR: runs, PPKDC_ENABLE_LAN_WORKERS: '0' },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});

async function api(path, data, expected = 200) {
  const response = await fetch(origin + path, data === undefined ? {} : {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const json = await response.json();
  assert.equal(response.status, expected, JSON.stringify(json));
  return json;
}

async function awaitJob(name, status, stopped = false) {
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const { jobs } = await api('/api/status');
    const job = jobs.find(item => item.name === name);
    assert.notEqual(job?.status, 'failed', job?.error);
    if (job?.status === status) {
      if (!stopped || !job.pid) return job;
      try { process.kill(job.pid, 0); } catch (error) { if (error.code === 'ESRCH') return job; }
    }
    await setTimeout(150);
  }
  assert.fail(`${name} did not reach ${status}.`);
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  const configuration = { modelLabel: '弯道验收', trainingHours: 12 / 3600, course: 'drill',
    focusSection: 15, flyingStart: true, automatic: true, seed: 17, learningRate: 0.0003,
    settings: { nSteps: 64, batchSize: 32, nEpochs: 1, environments: 4, stallSeconds: 1 } };
  await api('/api/training', { ...configuration, targetRaces: 1 }, 400);
  const first = await api('/api/training', configuration, 202);
  const done = await awaitJob(first.name, 'complete', true);
  assert.equal(done.stopReason, 'time-budget');
  assert.equal(done.courseDecisions.formal, 0);
  assert.ok(done.progress > 64);
  assert.equal(done.courseDecisions.practice, done.progress);
  assert.ok(done.episodes.some(race => race.outcome === 'drill-clear' && race.section !== 15 && race.practice.section === 15));
  assert.ok(done.episodes.every(race => race.practice?.section === 15 && race.practice.flying));
  const statePath = join(runs, first.name, 'publication.json');
  const index = JSON.parse(await readFile(statePath, 'utf8'));
  const report = JSON.parse(await readFile(join(runs, first.name, 'generations', index.latest, 'evaluation.json'), 'utf8'));
  assert.deepEqual(report.baseline, []);
  assert.equal(report.standard.candidate.scenario, 'standard-v1');
  assert.equal(report.standard.candidate.practice, undefined);

  // The short run verifies the plumbing. A known finish in the index exercises an older best generation.
  let best = index.generations[0];
  if (best === index.latest) {
    const token = best.endsWith('-11111111') ? '22222222' : '11111111';
    best = best.slice(0, 13) + token;
    const generations = join(runs, first.name, 'generations');
    await cp(join(generations, index.latest), join(generations, best), { recursive: true, errorOnExist: true, force: false });
    index.generations.unshift(best);
  }
  assert.notEqual(best, index.latest);
  index.fastest = { generation: best, timeMs: 92000 };
  await writeFile(statePath, JSON.stringify(index));
  // Even two snapshots of the same update must remain individually selectable.
  const bestCheckpoint = join(runs, first.name, 'generations', best, 'checkpoint.zip');
  execFileSync(python, ['-c', [
    'import json, sys, zipfile',
    'from pathlib import Path',
    'path = Path(sys.argv[1])',
    'with zipfile.ZipFile(path) as archive: members = {name: archive.read(name) for name in archive.namelist()}',
    'state = json.loads(members["state.json"])',
    'state["exportTestGeneration"] = sys.argv[2]',
    'members["state.json"] = json.dumps(state).encode()',
    'with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as out:',
    '    for name, data in members.items(): out.writestr(name, data)',
  ].join('\n'), bestCheckpoint, best], { windowsHide: true });
  const second = await api(`/api/training/${first.name}/resume`, { fromBest: true, trainingHours: 2 / 3600 }, 202);
  assert.notEqual(second.name, first.name);
  assert.equal(second.modelId, first.modelId);
  const resumed = await awaitJob(second.name, 'complete', true);
  assert.equal(resumed.resumeGeneration, best);
  assert.equal(resumed.resume, first.name);
  assert.equal(resumed.settings.environments, 4);
  assert.equal(resumed.courseDecisions.formal, 0);
  const bundle = await fetch(origin + '/api/models/' + first.name);
  assert.equal(bundle.status, 200);
  const upload = await fetch(origin + '/api/models', { method: 'POST', body: await bundle.arrayBuffer(),
    headers: { origin, 'content-type': 'application/zip' } });
  const imported = await upload.json();
  assert.equal(upload.status, 201, JSON.stringify(imported));
  assert.equal(imported.steps, Number(best.split('-')[0]));
  assert.ok((await api('/api/status')).jobs.find(job => job.name === imported.name)?.hasPolicy);
  for (const which of ['best', 'last']) {
    const download = await fetch(origin + `/api/models/${first.name}?which=${which}`);
    assert.equal(download.status, 200);
    assert.ok(download.headers.get('content-disposition').includes(`${first.name}-${which}-model.zip`));
    const marker = execFileSync(python, ['-c', [
      'import io, json, sys, zipfile',
      'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as pack:',
      '    print(json.loads(pack.read("state.json")).get("exportTestGeneration", ""))',
    ].join('\n')], { input: Buffer.from(await download.arrayBuffer()), encoding: 'utf8', windowsHide: true }).trim();
    assert.equal(marker, which === 'best' ? best : '');
  }
  await api(`/api/models/${first.name}?which=unknown`, undefined, 400);
  await api(`/api/models/${imported.name}?which=best`, undefined, 404);
  console.log('Hourly cutoff, four cars, section drill, formal timing, best continuation, and independent best/last model downloads passed.');
} finally {
  if (server.exitCode === null && !server.signalCode) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
}
