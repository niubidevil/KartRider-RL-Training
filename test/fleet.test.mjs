import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { trainingFleet } from '../web-sim/fleet.mjs';

const token = 'local-test-worker-token-not-used-by-production';
const names = ['policy.zip', 'policy.onnx', 'policy.json', 'evaluation.json', 'checkpoint.zip'];
const sample = join('.runtime', 'test-fixtures', 'acceptance-exact-continuous');

test('a worker reconnects after controller restart and uploads an existing artifact only once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ppkdc-fleet-test-'));
  let claimsEnabled = true;
  const open = () => trainingFleet(root, { token, port: 0, canClaim: () => claimsEnabled });
  let fleet = open();
  let address = await fleet.ready();
  const visit = (path, payload, auth = token) => fetch('http://127.0.0.1:' + address.port + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const hello = id => ({ id, display: id, cpus: 2 });
  try {
    assert.equal((await visit('/claim', hello('worker-a'), 'wrong')).status, 403);
    await visit('/claim', hello('worker-a'));
    await visit('/claim', hello('worker-b'));
    const { name } = fleet.enqueue('worker-a', { steps: 256, seed: 17, learningRate: 0.0003 });
    assert.equal((await (await visit('/claim', hello('worker-b'))).json()).job, null);
    claimsEnabled = false;
    assert.equal((await (await visit('/claim', hello('worker-a'))).json()).job, null);
    assert.equal(fleet.list()[0].status, 'queued');
    claimsEnabled = true;
    const { job } = await (await visit('/claim', hello('worker-a'))).json();
    assert.equal(job.name, name);
    const lease = { workerId: 'worker-a', name, leaseKey: job.leaseKey };
    await visit('/progress', { ...lease, progress: 128, status: 'running', stepsPerSecond: 51, sessionSeconds: 2.5 });
    await fleet.close();
    fleet = open();
    address = await fleet.ready();
    claimsEnabled = false;
    assert.equal((await (await visit('/claim', hello('worker-a'))).json()).job.leaseKey, job.leaseKey);
    assert.equal(fleet.list()[0].progress, 128);
    assert.equal(fleet.list()[0].stepsPerSecond, 51);
    assert.equal(fleet.list()[0].sessionSeconds, 2.5);

    const artifact = Object.fromEntries(await Promise.all(names.map(async leaf => [
      leaf, (await readFile(join(sample, leaf))).toString('base64'),
    ])));
    assert.equal((await visit('/publish', { ...lease, artifact })).status, 200);
    assert.equal((await visit('/publish', { ...lease, artifact })).status, 200);
    assert.equal((await visit('/publish', {
      ...lease, artifact: { ...artifact, 'policy.json': Buffer.from('changed').toString('base64') },
    })).status, 409);
    assert.deepEqual(await readdir(join(root, 'runs')), [name]);
    assert.equal(fleet.list()[0].status, 'complete');
    assert.equal((await (await visit('/claim', hello('worker-a'))).json()).job, null);
  } finally {
    await fleet.close();
    await rm(root, { recursive: true });
  }
});

test('the worker process picks up a queued job and publishes its existing result without training', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ppkdc-agent-test-'));
  const controller = join(root, 'controller');
  const worker = join(root, 'worker');
  const workerCode = join(worker, 'web-sim');
  const id = 'worker-process';
  const fleet = trainingFleet(controller, { token, port: 0 });
  let agent;
  try {
    const address = await fleet.ready();
    const url = 'http://127.0.0.1:' + address.port;
    const registration = await fetch(url + '/claim', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ id, display: id, cpus: 1 }),
    });
    assert.equal(registration.status, 200);
    const { name } = fleet.enqueue(id, { steps: 256, seed: 17, learningRate: 0.0003 });
    const cache = join(worker, '.runtime', 'remote-cache', name);
    const training = join(worker, 'training');
    await Promise.all([mkdir(cache, { recursive: true }), mkdir(workerCode, { recursive: true }), mkdir(training, { recursive: true })]);
    await Promise.all([
      ...['agent.mjs', 'jobs.mjs', 'local-training-resources.mjs', 'race-catalog.mjs', 'race-catalog.json', 'game-version.mjs',
        'recording-format.mjs', 'resource-state.mjs', 'training-settings.mjs', 'vehicle-assets.json', 'publication.mjs', 'task-monitor.mjs']
        .map(file => copyFile(join('web-sim', file), join(workerCode, file))),
      copyFile(join('training', 'settings.json'), join(training, 'settings.json')),
      ...names.map(file => copyFile(join(sample, file), join(cache, file))),
    ]);

    agent = spawn(process.execPath, [join(workerCode, 'agent.mjs')], {
      cwd: worker, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, PPKDC_WORKER_ID: id, PPKDC_WORKER_TOKEN: token, PPKDC_WORKER_URL: url,
        PPKDC_PYTHON: join(worker, 'unavailable-python.exe') },
    });
    const deadline = Date.now() + 10_000;
    while (fleet.list()[0].status !== 'complete' && agent.exitCode === null && Date.now() < deadline) {
      await setTimeout(100);
    }
    assert.equal(fleet.list()[0].status, 'complete');
    assert.equal(fleet.list()[0].workerId, id);
    for (const file of names) {
      assert.deepEqual(await readFile(join(controller, 'runs', name, file)), await readFile(join(sample, file)));
    }
  } finally {
    if (agent && agent.exitCode === null && agent.signalCode === null) {
      const closed = once(agent, 'close');
      agent.kill();
      await closed;
    }
    await fleet.close();
    await rm(root, { recursive: true });
  }
});
