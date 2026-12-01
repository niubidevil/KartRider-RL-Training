import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { availableParallelism, hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { validRunName } from './jobs.mjs';
import { publishedFile } from './publication.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = new URL(process.env.PPKDC_WORKER_URL ?? 'http://127.0.0.1:8794');
const token = process.env.PPKDC_WORKER_TOKEN;
const id = process.env.PPKDC_WORKER_ID ?? hostname().replace(/[^a-z0-9-]/gi, '-').toLowerCase();
const python = process.env.PPKDC_PYTHON ?? join(root, '.runtime', 'python', 'Scripts', 'python.exe');
const cache = join(root, '.runtime', 'remote-cache');
const files = ['policy.zip', 'policy.onnx', 'policy.json', 'evaluation.json', 'checkpoint.zip'];

if (!token || token.length < 24 || !validRunName(id) ||
    !['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password) {
  throw new TypeError('Configure PPKDC_WORKER_URL, PPKDC_WORKER_ID and a private PPKDC_WORKER_TOKEN.');
}

let task;
const childEnv = { ...process.env };
delete childEnv.PPKDC_WORKER_TOKEN;

async function request(path, payload) {
  const response = await fetch(new URL(path, destination), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000), headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error('Dispatch endpoint returned HTTP ' + response.status);
  return response;
}

function lease(current) {
  return { workerId: id, name: current.job.name, leaseKey: current.job.leaseKey };
}

async function start(job) {
  if (!validRunName(job.name)) throw new Error('Dispatcher returned an invalid job ID.');
  await mkdir(cache, { recursive: true });
  const output = join(cache, job.name);
  const current = { job, output, progress: 0, phase: 'running', message: '' };
  task = current;
  console.log('训练任务 ' + job.name);
  if (existsSync(publishedFile(output, 'evaluation.json'))) {
    current.phase = 'publish';
    return;
  }
  const args = ['-u', join(root, 'training', 'train.py'), '--output', output, '--cores', String(job.cores)];
  if (existsSync(join(output, 'checkpoint.zip'))) {
    args.push('--continue-session');
  } else {
    if (existsSync(output)) await rename(output, output + '-failed-' + Date.now());
    args.push('--steps', String(job.steps), '--seed', String(job.seed), '--learning-rate', String(job.learningRate),
      '--policy-mode', job.policyMode ?? 'speed');
    if (job.qualification) args.push('--qualification');
    if (job.resume) {
      const parent = join(cache, job.name + '-parent.zip');
      const response = await request('/parent', lease(current));
      await writeFile(parent, Buffer.from(await response.arrayBuffer()));
      args.push('--resume', parent);
    }
  }
  const child = spawn(python, args, { cwd: root, env: childEnv, windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const event = JSON.parse(line);
      if (event.event === 'start') current.startSteps = event.startSteps;
      if (event.event === 'update') {
        current.progress = event.steps - (current.startSteps ?? 0);
        current.stepsPerSecond = event.stepsPerSecond;
        current.sessionSeconds = event.sessionSeconds;
        const { samples, physicalSteps, totalPhysicalSteps, elapsedSeconds } = event;
        current.measurement = { samples, physicalSteps, totalPhysicalSteps, elapsedSeconds };
      }
      if (event.event === 'episode') current.episode = event;
      if (event.event === 'evaluating') current.phase = 'evaluating';
    } catch {
      current.message = (current.message + line).slice(-6000);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', message => { current.message = (current.message + message).slice(-6000); });
  child.on('error', error => { current.message = error.message; });
  child.on('close', code => { current.phase = code === 0 ? 'publish' : 'failed'; });
}

let previousError = '';
while (true) {
  try {
    const heartbeat = await request('/claim', { id, display: hostname(), cpus: availableParallelism() });
    const { job } = await heartbeat.json();
    if (!task && job) {
      try {
        await start(job);
      } catch (error) {
        if (task) {
          task.phase = 'failed';
          task.message = error.message;
        } else throw error;
      }
    }
    if (task?.phase === 'publish') {
      const artifact = Object.fromEntries(await Promise.all(files.map(async name => [
        name, (await readFile(name === 'checkpoint.zip' ? join(task.output, name) : publishedFile(task.output, name))).toString('base64'),
      ])));
      await request('/publish', { ...lease(task), artifact });
      console.log('结果已送达 ' + task.job.name);
      task = undefined;
    } else if (task) {
      await request('/progress', {
        ...lease(task), progress: task.progress, status: task.phase, episode: task.episode,
        stepsPerSecond: task.stepsPerSecond, sessionSeconds: task.sessionSeconds,
        measurement: task.measurement,
        ...(task.phase === 'failed' ? { error: task.message } : {}),
      });
      if (task.phase === 'failed') task = undefined;
    }
    previousError = '';
  } catch (error) {
    if (previousError !== error.message) console.error(error.message);
    previousError = error.message;
  }
  await setTimeout(2300);
}
