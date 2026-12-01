import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { publishedFile } from '../web-sim/publication.mjs';

const directory = resolve(process.argv[2]);
const python = resolve('.runtime/python/Scripts/python.exe');
const port = process.env.PPKDC_MEASURE_PORT ?? '8934';
const origin = 'http://127.0.0.1:' + port;
await mkdir(directory);
const server = spawn(process.execPath, ['web-sim/server.mjs'], {
  env: { ...process.env, PPKDC_PORT: port, PPKDC_RUNS_DIR: join(directory, 'monitor-runs'),
    PPKDC_STATE_DIR: join(directory, 'monitor-jobs'), PPKDC_TUNING_DIR: join(directory, 'monitor-tuning') },
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});

async function probe() {
  const start = performance.now();
  const response = await fetch(origin + '/api/status');
  assert.equal(response.status, 200);
  await response.json();
  return performance.now() - start;
}

try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => assert.fail('Server exited.'))]);
  const idle = [];
  for (let index = 0; index < 20; ++index) { idle.push(await probe()); await setTimeout(50); }
  const results = [];
  for (const environments of [1, 4, 8, 16]) {
    const path = join(directory, String(environments));
    const settings = { environments, nSteps: 256, batchSize: 64, nEpochs: 1, timeoutSeconds: 16 };
    let sampling = false;
    let exited = false;
    const latency = [];
    const events = [];
    const start = performance.now();
    const processRun = spawn(python, ['training/train.py', '--output', path, '--seed', '17', '--steps', '2048',
      '--cores', '1', '--settings', JSON.stringify(settings)], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const completed = once(processRun, 'exit').then(([code]) => { exited = true; return code; });
    const monitor = (async () => {
      while (!exited) {
        if (sampling) latency.push(await probe());
        await setTimeout(50);
      }
    })();
    for await (const line of createInterface({ input: processRun.stdout })) {
      const event = JSON.parse(line);
      events.push(event);
      if (event.event === 'start') sampling = true;
      if (event.event === 'evaluating') sampling = false;
    }
    assert.equal(await completed, 0);
    await monitor;
    const wallSeconds = (performance.now() - start) / 1000;
    const report = JSON.parse(await readFile(publishedFile(path, 'evaluation.json'), 'utf8'));
    const counts = events.filter(event => event.event === 'update');
    const metrics = report.metrics;
    assert.equal(metrics.decisions, 2048);
    assert.equal(metrics.physicalSteps, counts.reduce((total, item) => total + item.physicalSteps, 0));
    const memory = counts.map(item => item.residentBytes).filter(Number.isFinite);
    const result = { environments, cpuCores: 1, seed: 17, decisionMs: 64, ...metrics, wallSeconds,
      decisionsPerSecond: metrics.decisions / metrics.samplingSeconds,
      ticksPerSecond: metrics.physicalSteps / metrics.samplingSeconds,
      highestObservedResidentBytes: memory.length ? Math.max(...memory) : null, statusLatencyMs: latency };
    results.push(result);
    await writeFile(join(directory, 'summary.json'), JSON.stringify({ idle, results }, null, 2));
    console.log(JSON.stringify({ ...result, statusLatencyMs: latency.length }));
  }
} finally {
  if (server.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
}
