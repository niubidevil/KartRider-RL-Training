import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validRunName } from './jobs.mjs';
import { taskMonitor, taskPace } from './task-monitor.mjs';

const liveMs = 15_000;
const resultFiles = ['policy.zip', 'policy.onnx', 'policy.json', 'evaluation.json', 'checkpoint.zip'];
const active = job => ['queued', 'running', 'evaluating'].includes(job.status);

function equalKey(left, right) {
  const a = Buffer.from(left ?? '', 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function jsonRequest(request, limit) {
  if (request.headers['content-type'] !== 'application/json') throw new TypeError('JSON required.');
  let total = 0;
  const parts = [];
  for await (const chunk of request) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error('Worker payload too large.'), { statusCode: 413 });
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

export function trainingFleet(root, { token, bind = '127.0.0.1', port = 8794, canClaim = () => true } = {}) {
  const directory = join(root, '.runtime', 'remotes');
  const file = join(directory, 'state.json');
  const runDir = name => join(root, 'runs', name);
  const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { workers: [], jobs: [] };
  const configured = typeof token === 'string' && token.length >= 24;
  if (token && !configured) throw new TypeError('Worker token must have at least 24 characters.');

  function save() {
    mkdirSync(directory, { recursive: true });
    const temporary = file + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, JSON.stringify(state), { flag: 'wx' });
    renameSync(temporary, file);
  }

  function worker(id) {
    return state.workers.find(entry => entry.id === id);
  }

  function lease(workerId, jobName, key) {
    const job = state.jobs.find(job => job.workerId === workerId && job.name === jobName);
    if (!job || !equalKey(key, job.leaseKey)) throw Object.assign(new Error('Unknown worker lease.'), { statusCode: 404 });
    return job;
  }

  function claim(payload) {
    if (!validRunName(payload.id) || typeof payload.display !== 'string' || payload.display.length > 100 ||
        !Number.isInteger(payload.cpus) || payload.cpus < 1 || payload.cpus > 512) {
      throw new TypeError('Invalid worker identity.');
    }
    let record = worker(payload.id);
    const changed = !record || record.display !== payload.display || record.cpus !== payload.cpus;
    if (!record) {
      record = { id: payload.id };
      state.workers.push(record);
    }
    Object.assign(record, { lastSeen: Date.now(), display: payload.display, cpus: payload.cpus });
    const job = state.jobs.find(job => job.workerId === payload.id && active(job) && (job.status !== 'queued' || canClaim()));
    if (job?.status === 'queued') {
      job.status = 'running';
      save();
    } else if (changed) save();
    return { job: job ? {
      name: job.name, steps: job.steps, seed: job.seed, learningRate: job.learningRate,
      cores: job.cores, resume: job.resume, qualification: job.qualification,
      policyMode: job.policyMode, leaseKey: job.leaseKey,
    } : null };
  }

  function progress(payload) {
    const job = lease(payload.workerId, payload.name, payload.leaseKey);
    if (!active(job)) return { accepted: false };
    if (!Number.isInteger(payload.progress) || payload.progress < 0 || payload.progress > job.steps ||
        !['running', 'evaluating', 'failed'].includes(payload.status)) throw new TypeError('Invalid worker progress.');
    const time = Date.now();
    worker(payload.workerId).lastSeen = time;
    if (payload.progress >= job.progress && Number.isFinite(payload.stepsPerSecond) && payload.stepsPerSecond > 0 &&
        Number.isFinite(payload.sessionSeconds) && payload.sessionSeconds >= 0) {
      job.stepsPerSecond = payload.stepsPerSecond;
      job.sessionSeconds = payload.sessionSeconds;
      if (payload.progress > job.progress || !job.measurement) {
        const values = payload.measurement;
        if (values && [values.samples, values.physicalSteps, values.totalPhysicalSteps].every(n => Number.isSafeInteger(n) && n >= 0)
          && values.samples > 0 && Number.isFinite(values.elapsedSeconds) && values.elapsedSeconds >= 0) {
          job.measurement = { samples: values.samples, physicalSteps: values.physicalSteps, totalPhysicalSteps: values.totalPhysicalSteps,
            elapsedSeconds: values.elapsedSeconds, updatedAt: time };
        }
      }
    }
    job.progress = Math.max(payload.progress, job.progress);
    job.status = payload.status;
    if (payload.episode && Number.isFinite(payload.episode.timeMs) && Number.isInteger(payload.episode.steps) &&
        !job.episodes.some(episode => episode.steps === payload.episode.steps)) {
      job.episodes.push({
        steps: payload.episode.steps, timeMs: payload.episode.timeMs,
        outcome: payload.episode.outcome === 'finished' ? 'finished' : 'failed',
        crashes: Number(payload.episode.crashes) || 0,
      });
      if (job.episodes.length > 120) job.episodes.shift();
    }
    if (payload.status === 'failed') job.error = String(payload.error ?? '训练机进程失败。').slice(-8000);
    save();
    return { accepted: true };
  }

  function publish(payload) {
    const job = lease(payload.workerId, payload.name, payload.leaseKey);
    if (job.status === 'failed') throw Object.assign(new Error('Worker lease failed.'), { statusCode: 409 });
    const artifact = payload.artifact;
    if (!artifact || Object.keys(artifact).length !== resultFiles.length ||
        resultFiles.some(name => typeof artifact[name] !== 'string')) throw new TypeError('Incomplete worker artifact.');
    const files = resultFiles.map(name => [name, Buffer.from(artifact[name], 'base64')]);
    const fingerprint = createHash('sha256');
    for (const [name, bytes] of files) {
      if (!bytes.length) throw new TypeError('Empty artifact ' + name);
      fingerprint.update(name).update(bytes);
    }
    const digest = fingerprint.digest('hex');
    const destination = runDir(job.name);
    const marker = join(destination, 'worker-result.json');
    if (existsSync(destination)) {
      if (!existsSync(marker) || JSON.parse(readFileSync(marker, 'utf8')).digest !== digest) {
        throw Object.assign(new Error('Existing run differs from the uploaded result.'), { statusCode: 409 });
      }
    } else {
      const staging = join(directory, 'upload-' + randomUUID());
      const report = JSON.parse(files.find(([name]) => name === 'evaluation.json')[1].toString('utf8'));
      if (!Number.isInteger(report.steps) || report.steps < job.steps ||
          ![report.baseline, report.candidate].every(rows => Array.isArray(rows) && rows.length &&
            rows.every(row => Number.isFinite(row.timeMs) && Number.isInteger(row.crashes) &&
              ['finished', 'stalled', 'timeout'].includes(row.outcome)))) {
        throw new TypeError('Invalid evaluation report.');
      }
      mkdirSync(staging, { recursive: true });
      for (const [name, bytes] of files) writeFileSync(join(staging, name), bytes, { flag: 'wx' });
      writeFileSync(join(staging, 'worker-result.json'), JSON.stringify({ worker: job.workerId, digest }));
      mkdirSync(join(root, 'runs'), { recursive: true });
      renameSync(staging, destination);
    }
    job.status = 'complete';
    job.progress = job.steps;
    save();
    return { accepted: true };
  }

  let listener;
  if (configured) {
    listener = createServer(async (request, response) => {
      const send = (status, body) => {
        response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(body));
      };
      if (request.method !== 'POST' || !equalKey(request.headers.authorization, 'Bearer ' + token)) {
        return send(403, { error: 'Worker authentication required.' });
      }
      try {
        const path = request.url;
        if (!['/claim', '/progress', '/publish', '/parent'].includes(path)) return send(404, { error: 'Unknown worker endpoint.' });
        const payload = await jsonRequest(request, path === '/publish' ? 16 * 1024 ** 2 : 16 * 1024);
        if (path === '/claim') return send(200, claim(payload));
        if (path === '/progress') return send(200, progress(payload));
        if (path === '/publish') return send(200, publish(payload));
        const job = lease(payload.workerId, payload.name, payload.leaseKey);
        if (!job.resume) return send(404, { error: 'No parent model.' });
        const parent = join(runDir(job.resume), 'policy.zip');
        response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': statSync(parent).size });
        const stream = createReadStream(parent);
        stream.on('error', error => response.destroy(error));
        stream.pipe(response);
      } catch (error) {
        if (response.headersSent) return response.destroy(error);
        return send(error.statusCode ?? (error instanceof TypeError || error instanceof SyntaxError ? 400 : 500), {
          error: error.message,
        });
      }
    });
    listener.listen(port, bind);
  }

  return {
    configured,
    ready: async () => {
      if (listener && !listener.listening) await once(listener, 'listening');
      return listener?.address();
    },
    close: () => listener ? new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve())) : undefined,
    workers: () => state.workers.map(record => ({
      ...record, online: Date.now() - record.lastSeen < liveMs,
      busy: state.jobs.some(job => job.workerId === record.id && active(job)),
    })),
    list: () => state.jobs.map(({ leaseKey, measurement, ...job }) => {
      const updates = Number.isFinite(job.stepsPerSecond) ? [{ ...measurement, steps: job.progress,
        stepsPerSecond: job.stepsPerSecond, sessionSeconds: job.sessionSeconds }] : [];
      return { ...job, remote: true, changes: [], updates: [],
        monitor: { ...taskMonitor(runDir(job.name)), ...taskPace(job, updates, null), finishAware: false } };
    }),
    enqueue(id, values) {
      const machine = worker(id);
      if (!configured || !machine || Date.now() - machine.lastSeen >= liveMs) {
        throw Object.assign(new Error('所选训练机不在线。'), { statusCode: 409 });
      }
      if (state.jobs.some(job => job.workerId === id && active(job))) {
        throw Object.assign(new Error('所选训练机的训练槽正在使用。'), { statusCode: 409 });
      }
      const { steps, seed, learningRate, resume = '', cores = 1, qualification = false, policyMode = 'full' } = values;
      if (!Number.isInteger(steps) || steps < 256 || steps > 1_000_000 || steps % 256 ||
          !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
          !Number.isFinite(learningRate) || learningRate < 0.000001 || learningRate > 0.01 ||
          !Number.isInteger(cores) || cores < 1 || cores > Math.min(8, machine.cpus) ||
          typeof qualification !== 'boolean' ||
          policyMode !== 'full' ||
          (resume !== '' && (!validRunName(resume) || !existsSync(join(runDir(resume), 'policy.zip'))))) {
        throw new TypeError('远程任务参数、核心数或来源模型无效。');
      }
      const name = new Date().toISOString().replace(/[-:.TZ]/g, '') + '-remote-' + randomUUID().slice(0, 8);
      state.jobs.push({
        name, createdAt: new Date().toISOString(), workerId: id, steps, seed, learningRate, resume, cores, qualification, policyMode,
        status: 'queued', progress: 0, episodes: [], recoverable: false, leaseKey: randomUUID(),
      });
      save();
      return { name };
    },
  };
}
