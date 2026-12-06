import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync, lstatSync, rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { defaultSelection, requireSelection, sameSelection, selectionOf } from './race-catalog.mjs';
import { applySettingOverrides, archivedSettings, contract, defaults, drivingSettings, validateCustomParameters, validateSeeds, validateSettings } from './training-settings.mjs';
import { gameRevision } from './game-version.mjs';
import { pinnedGameRevision, recordFrameMs } from './recording-format.mjs';
import { committedBatchStep, committedRecord, hasPublishedPolicy, publishedFile, publishedState } from './publication.mjs';
import { bestOfficial, taskMonitor, taskPace } from './task-monitor.mjs';
import { allocateTraining } from './local-training-resources.mjs';

export const validRunName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,100}$/i.test(name);
export const sameModelId = (left, right) => validRunName(left) && validRunName(right) &&
  left.toLowerCase() === right.toLowerCase();
export const modelOf = run => run.modelId ?? run.name;
const validRate = rate => Number.isFinite(rate) && rate >= 0.000001 && rate <= 0.01;
const raceCount = count => Number.isInteger(count) && count >= 0 && count <= 100_000;
const hoursToSeconds = hours => {
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 1 / 3600 || hours > 24) {
    throw new TypeError('训练时长须在 1 秒至 24 小时之间。');
  }
  return Math.round(hours * 3600);
};
function raceStepBudget(races, settings) {
  const timeoutSteps = Math.ceil(settings.timeoutSeconds * 1000 / (recordFrameMs * settings.fullTicks));
  return Math.ceil(races * timeoutSteps / settings.nSteps) * settings.nSteps;
}
const modelFiles = new Set(['checkpoint.zip', 'policy.zip', 'policy.json', 'policy.onnx']);
const deletedModel = /^_deleted-model-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function cleanDeletedModels(runs) {
  if (!existsSync(runs)) return;
  for (const item of readdirSync(runs, { withFileTypes: true })) {
    if (!item.isDirectory() || !deletedModel.test(item.name)) continue;
    try { rmSync(join(runs, item.name), { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { console.error('已删除模型的档案清理失败 · ' + error.message); }
  }
}

function writeJson(path, data) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(data), { encoding: 'utf8', flag: 'wx' });
  renameSync(temporary, path);
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function conflict(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

export function trainingJobs(root, python, stateDir, runs = join(root, 'runs'),
    { canAdvance = () => true, cudaReady = () => true } = {}) {
  mkdirSync(stateDir, { recursive: true });
  cleanDeletedModels(runs);
  const jobFile = name => join(stateDir, name + '.json');
  const jobLog = name => join(stateDir, name + '.log');
  const runDirectory = name => join(runs, name);
  const schedulerFile = join(stateDir, 'preferences', 'training-slots.json');
  const claimFile = (name, attempt) => join(stateDir, name + '.' + attempt + '.claim');
  const slotLimit = () => {
    if (!existsSync(schedulerFile)) return 1;
    try {
      const { slots } = JSON.parse(readFileSync(schedulerFile, 'utf8')) ?? {};
      return Number.isInteger(slots) && slots >= 1 && slots <= 4 ? slots : 1;
    } catch (error) {
      if (error instanceof SyntaxError || error.code === 'ENOENT') return 1;
      throw error;
    }
  };
  const currentVersion = job => (job.gameRevision ?? pinnedGameRevision) === gameRevision;
  const savedJob = name => validRunName(name) && existsSync(jobFile(name))
    ? JSON.parse(readFileSync(jobFile(name), 'utf8')) : null;

  function filesForModel(name) {
    const dir = runDirectory(name);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return [];
    return [...modelFiles].filter(file => existsSync(file === 'checkpoint.zip' ? join(dir, file) : publishedFile(dir, file)));
  }
  function selectionError(job) {
    if (!currentVersion(job)) return '请切换至训练任务所用的游戏端版本。';
    try { requireSelection(job); } catch (error) { return error.message; }
    if (job.resume && !job.pendingResume) {
      try {
        if (!existsSync(publishedFile(runDirectory(job.resume), 'policy.zip',
          undefined, job.derivedFrom?.generation ?? job.resumeGeneration))) return '来源模型封存已不可用。';
      } catch (error) {
        return '无法读取来源模型封存 · ' + error.message;
      }
    }
    return '';
  }

  function dispatchState(job, lastEvent) {
    if (job.cancelled) return 'ended';
    if (!job.dispatch) {
      // Older tasks have no claim lock. A terminal log is their durable exit record.
      if (['complete', 'paused'].includes(lastEvent) ||
          (lastEvent === 'segment-ready' && job.group && !job.trainingSeconds)) return 'ended';
      return processExists(job.pid) ? 'occupied' : 'ended';
    }
    const claim = claimFile(job.name, job.dispatch.id);
    let marker;
    try { marker = readFileSync(claim, 'utf8'); }
    catch (error) {
      if (error.code === 'EBUSY') return 'occupied';
      if (error.code !== 'ENOENT') throw error;
    }
    if (marker === 'revoked') return 'retry';
    if (Number(marker) > 0) {
      // Windows locks the claim's first byte for the actual trainer lifetime.
      // A readable claimed marker then belongs to an exited trainer, regardless of PID reuse.
      if (process.platform === 'win32' && job.dispatch.lockedClaim) return 'ended';
      return processExists(Number(marker)) ? 'occupied' : 'ended';
    }
    if (job.dispatch.failed) return 'ended';
    if (Date.now() - job.dispatch.time < 60_000 || processExists(job.pid)) return 'occupied';
    try {
      writeFileSync(claim, 'revoked', { flag: marker === undefined ? 'wx' : 'r+' });
    } catch (error) {
      if (error.code === 'EEXIST' || error.code === 'EBUSY') return 'occupied';
      throw error;
    }
    return 'retry';
  }

  function restoreDispatch(job) {
    const { continued, history } = job.dispatch;
    const restored = { ...job, queued: true, pid: null, allocation: undefined, dispatch: undefined,
      pendingResume: continued || undefined, pendingHistory: history };
    writeJson(jobFile(job.name), restored);
    return restored;
  }

  function queuedJobs(all) {
    return all.filter(job => job.queued).sort((a, b) =>
      a.queueTime - b.queueTime || (a.queueOrder ?? 0) - (b.queueOrder ?? 0) ||
      a.name.localeCompare(b.name));
  }

  function queueWait(job, all) {
    if (job.queueProblem) return job.queueProblem;
    if (job.device === 'cuda' && !cudaReady()) return '等待可用 CUDA 运行时';
    if (all.some(item => item.name !== job.name && item.slotOccupied && sameModelId(modelOf(item), modelOf(job)))) {
      return '等待同一模型的训练结束';
    }
    if (!job.group) return '';
    const group = all.filter(item => item.group === job.group && item.name !== job.name);
    if (!job.pendingResume && group.some(item => item.queued && (item.pendingResume ||
        (item.completedSegments < job.completedSegments ||
          item.completedSegments === job.completedSegments && item.groupOrder < job.groupOrder)))) {
      return '等待前序种子';
    }
    if (group.some(item => item.slotOccupied ||
        (item.continuedAs ? all.some(next => next.name === item.continuedAs && (next.queued || next.slotOccupied)) :
          !item.queued && ['failed', 'paused'].includes(item.status) &&
          !(item.automatic && ['step-budget', 'time-budget'].includes(item.stopReason))))) {
      return '等待同组训练继续或结束';
    }
    return '';
  }

  function nextOrder(all = list()) {
    return all.reduce((order, job) => Math.max(order, job.queueOrder ?? 0), 0) + 1;
  }

  function requireModelIdle(id, all) {
    if (all.some(job => sameModelId(modelOf(job), id) && (job.queued || job.slotOccupied))) {
      throw conflict('此模型已有运行中或排队的训练。');
    }
  }

  function inspect(job, omitted = () => false) {
    const logPath = jobLog(job.name);
    const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
    const events = [];
    const messages = [];
    for (const line of log.split(/\r?\n/).filter(Boolean)) {
      try {
        events.push(JSON.parse(line));
      } catch {
        messages.push(line);
      }
    }
    const attempt = events.findLastIndex(event => event.event === 'launch');
    const latest = events.slice(Math.max(attempt, 0));
    const last = latest.at(-1);
    const update = latest.findLast(event => ['update', 'paused', 'evaluating', 'complete'].includes(event.event));
    const metrics = latest.findLast(event => event.event === 'update');
    const start = latest.findLast(event => event.event === 'start');
    const earlierStart = events.findLast(event => event.event === 'start');
    const sealedEvent = events.findLast(event => event.event === 'paused' || (event.event === 'update' && event.sealed !== false));
    const sealedSteps = Math.max(start?.steps ?? 0, sealedEvent?.steps ?? 0);
    let episodes = [];
    let updates = [];
    for (const event of events) {
      if (event.event === 'start') {
        episodes = episodes.filter(row => row.steps <= event.steps);
        updates = updates.filter(row => row.steps <= event.steps);
      } else if (event.event === 'episode') episodes.push(event);
      else if (event.event === 'update') updates.push(event);
    }
    if (attempt >= 0 && !start) {
      episodes = episodes.filter(event => event.steps <= sealedSteps);
      updates = updates.filter(event => event.steps <= sealedSteps);
    }
    const evaluating = last?.event === 'evaluating';
    const complete = last?.event === 'complete';
    const dispatch = dispatchState(job, last?.event);
    if (dispatch === 'retry') job = restoreDispatch(job);
    const running = dispatch === 'occupied';
    const directory = runDirectory(job.name);
    const hasRun = existsSync(directory);
    let recorded = new Set();
    if (episodes.some(row => row.raceRecord)) {
      try { recorded = new Set(readdirSync(join(directory, 'records'))); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const replays = {};
    const committed = committedBatchStep(directory);
    const bottlenecks = new Map();
    for (const { raceRecord, outcome, timeMs, distance, lap, section, practice } of episodes) {
      if (!/^train-\d{12}(?:-[0-9a-f]{8})?$/.test(raceRecord ?? '')) continue;
      if (!committedRecord(raceRecord, committed)) continue;
      const id = 'local~' + job.name + '~' + raceRecord;
      const sample = { id, outcome, timeMs, distance, lap, section, practice,
        available: recorded.has(raceRecord + '.json') && !omitted(id) };
      replays.latest = sample;
      if (!practice && outcome === 'finished' && Number.isFinite(timeMs) && (!replays.best || timeMs < replays.best.timeMs)) replays.best = sample;
      if (outcome !== 'finished' && Number.isFinite(distance) && (!replays.farthest || distance >= replays.farthest.distance)) replays.farthest = sample;
      if (outcome === 'stalled' && Number.isInteger(lap) && Number.isInteger(section)) {
        const key = lap + ':' + section;
        bottlenecks.set(key, { ...sample, count: (bottlenecks.get(key)?.count ?? 0) + 1 });
      }
    }
    replays.bottleneck = [...bottlenecks.values()].sort((a, b) => b.count - a.count || b.distance - a.distance)[0];
    const pauseRequested = existsSync(join(directory, 'pause.request'));
    const segmentReady = job.automatic && !running && last?.event === 'segment-ready';
    const paused = last?.event === 'paused' || segmentReady && pauseRequested;
    const queued = !job.cancelled && (job.queued || (segmentReady && !!job.group && !paused));
    const queueProblem = queued ? selectionError({ ...job, pendingResume: job.pendingResume || segmentReady }) : '';
    const starting = running && job.dispatch && (!start || attempt < 0 || events[attempt].dispatch !== job.dispatch.id);
    const phase = job.cancelled ? 'cancelled' : queued ? 'queued' : starting ? 'starting' :
      complete ? 'complete' : paused ? (running ? 'pausing' : 'paused') : !running ? 'failed'
      : pauseRequested ? 'pausing' : evaluating ? 'evaluating' : 'running';
    const segment = latest.findLast(event => typeof event.completedSegments === 'number') ??
      events.findLast(event => typeof event.completedSegments === 'number' && event.steps <= sealedSteps);
    const changes = [];
    const launches = [];
    for (const event of events) {
      if (event.event === 'launch') {
        changes.push({ time: event.time, continued: event.continued, learningRate: event.learningRate });
        if (event.history) launches.push({ ...event.history, time: event.time });
      } else if (event.event === 'start' && changes.length) {
        changes.at(-1).step = event.steps;
      }
    }
    const publication = publishedState(directory);
    const lastMetricIndex = events.lastIndexOf(updates.at(-1));
    const launchTime = lastMetricIndex < 0 ? null : events.slice(0, lastMetricIndex).findLast(event => event.event === 'launch')?.time;
    const monitor = { ...taskMonitor(directory, publication, omitted),
      ...taskPace({ ...job, startSteps: earlierStart?.startSteps }, updates, Date.parse(launchTime)),
      finishAware: job.policyMode === 'full' ? Boolean(job.settings?.extendedObservation && job.settings?.detailedObservation)
        : job.policyMode === 'speed' ? false : null };
    return {
      ...job, ...selectionOf(job), queued, slotOccupied: running,
      queueTime: (segmentReady && !job.queued ? last.queuedAt : job.queuedAt) ?? (Date.parse(job.createdAt) || 0),
      createdAt: job.createdAt ?? changes[0]?.time ?? null, monitor,
      progress: Math.min(job.trainingSeconds || job.automatic || job.fixedInterval || job.checkpointRaces ? Infinity : job.steps,
        Math.max(0, (update?.steps ?? start?.steps ?? sealedSteps) - (earlierStart?.startSteps ?? 0))),
      completedSegments: segment?.completedSegments ?? 0, segmentProgress: segment?.segmentProgress ?? 0,
      sealedSteps, completedRaces: update?.completedRaces ?? start?.completedRaces ?? sealedEvent?.completedRaces ?? episodes.length,
      sealedRaces: Math.max(start?.completedRaces ?? 0, sealedEvent?.completedRaces ?? 0),
      status: phase, recoverable: existsSync(join(directory, 'checkpoint.zip')), hasPolicy: hasPublishedPolicy(directory),
      groupBlocking: Boolean(job.group && !job.continuedAs && !running && ['failed', 'paused'].includes(phase) &&
        !(job.automatic && ['step-budget', 'time-budget'].includes(last?.reason))),
      versionReady: currentVersion(job), queueProblem,
      stepsPerSecond: metrics?.stepsPerSecond, sessionSeconds: metrics?.sessionSeconds,
      trainingElapsedSeconds: metrics?.trainingElapsedSeconds,
      courseDecisions: events.findLast(event => event.courseDecisions)?.courseDecisions,
      fastest: publication?.fastest ?? null,
      rollback: latest.findLast(event => event.event === 'rollback'),
      physicalStepsPerSecond: metrics?.samplingSeconds ? metrics.physicalSteps / metrics.samplingSeconds : undefined,
      decisionsPerSecond: metrics?.samplingSeconds ? metrics.samples / metrics.samplingSeconds : undefined,
      residentBytes: metrics?.residentBytes,
      episodes: hasRun ? episodes.slice(-120) : [],
      replays,
      bestEpisode: hasRun ? episodes.filter(event => !event.practice && event.outcome === 'finished' &&
        committedRecord(event.raceRecord ?? '', committed) &&
        !omitted(event.raceRecord && 'local~' + job.name + '~' + event.raceRecord))
        .reduce((best, race) => !best || race.timeMs < best.timeMs ? race : best, null) : null,
      periodic: hasRun ? events.filter(event => event.event === 'periodic').slice(-120) : [],
      demonstration: events.findLast(event => event.event === 'demonstration'),
      stopReason: complete || paused ? last.reason : undefined,
      updates: updates.slice(-120),
      changes, launches,
      error: phase === 'failed' ? messages.slice(-24).join('\n') || '训练进程提前结束。' : queueProblem,
    };
  }

  function list(omitted) {
    return readdirSync(stateDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json') && validRunName(entry.name.slice(0, -5)))
      .map(entry => inspect(JSON.parse(readFileSync(join(stateDir, entry.name), 'utf8')), omitted))
      .sort((a, b) => b.name.localeCompare(a.name));
  }

  function launch(job, continued, history, allocation) {
    const reason = selectionError({ ...job, pendingResume: continued });
    if (reason) throw conflict(reason);
    const directory = runDirectory(job.name);
    const trainingThreads = allocation.cpuSlots.length;
    const args = ['-u', join(root, 'training', 'train.py'), '--output', directory, '--cores', String(trainingThreads),
      '--cpu-slots', allocation.cpuSlots.join(',')];
    if (job.modelId) args.push('--ranked-records');
    if (job.fastestOnly) args.push('--fastest-only');
    args.push('--learning-rate', String(job.learningRate));
    if (job.fixedInterval) args.push('--checkpoint-interval', String(job.fixedInterval));
    if (job.automatic && job.group && !job.trainingSeconds) args.push('--yield-segment');
    if (continued) {
      args.push('--continue-session', '--total-training-steps', String(job.steps));
      if (job.targetRaces) args.push('--total-training-races', String(job.targetRaces));
      const oldPause = join(directory, 'pause.request');
      if (existsSync(oldPause)) unlinkSync(oldPause);
    } else {
      args.push('--steps', String(job.steps), '--seed', String(job.seed), '--policy-mode', job.policyMode ?? 'speed');
      if (job.device) args.push('--device', job.device);
      if (job.trainingSeconds) args.push('--training-seconds', String(job.trainingSeconds));
      if (job.targetRaces) args.push('--target-races', String(job.targetRaces));
      if (job.checkpointRaces) args.push('--checkpoint-races', String(job.checkpointRaces));
      if (job.autoRaceBudget) args.push('--auto-race-budget');
      if (job.automatic) args.push('--automatic');
      args.push('--track', job.track, '--kart', String(job.kart));
      args.push('--settings', JSON.stringify(archivedSettings(job.settings)));
      if (job.resume) {
        const directory = runDirectory(job.resume);
        args.push('--resume', publishedFile(directory, 'policy.zip', undefined, job.derivedFrom?.generation ?? job.resumeGeneration));
      }
      if (job.derivedFrom) args.push('--derive-from', JSON.stringify(job.derivedFrom));
      if (job.course) args.push('--course', job.course);
      if (job.focusSection != null) args.push('--focus-section', String(job.focusSection));
      if (job.flyingStart) args.push('--flying-start');
      if (job.qualification) args.push('--qualification');
    }
    const logPath = join(stateDir, job.name + '.log');
    const dispatch = { id: randomUUID(), time: Date.now(), continued, history, lockedClaim: process.platform === 'win32' };
    const committed = { ...job, queued: false, pendingResume: undefined, pendingHistory: undefined, pid: null,
      allocation, trainingThreads, dispatch };
    writeJson(jobFile(job.name), committed);
    const handle = openSync(logPath, 'a');
    try {
      writeFileSync(handle, JSON.stringify({
        event: 'launch', time: new Date().toISOString(), continued, learningRate: job.learningRate, dispatch: dispatch.id,
        ...(history ? { history } : {}),
      }) + '\n');
      const child = spawn(python, args, { cwd: root, windowsHide: true, detached: true, stdio: ['ignore', handle, handle],
        env: { ...process.env, PPKDC_DISPATCH_CLAIM: claimFile(job.name, dispatch.id) } });
      child.on('error', error => {
        writeFileSync(logPath, String(error) + '\n', { flag: 'a' });
        const saved = savedJob(job.name);
        if (saved?.dispatch?.id === dispatch.id) writeJson(jobFile(job.name), { ...saved, dispatch: { ...dispatch, failed: true } });
      });
      child.unref();
      writeJson(jobFile(job.name), { ...committed, pid: child.pid ?? null });
    } finally {
      closeSync(handle);
    }
  }

  function enqueue(job, resume, history) {
    writeJson(jobFile(job.name), { ...job, cancelled: false, queued: true, pendingResume: resume,
      pendingHistory: history, pid: null, dispatch: undefined, allocation: undefined, queuedAt: Date.now(), queueOrder: nextOrder() });
    api.advance();
    return { name: job.name, modelId: modelOf(job), waiting: savedJob(job.name).queued };
  }

  function catalog(currentJobs = list()) {
    const members = new Map(currentJobs.map(job => [job.name, job]));
    for (const model of api.models()) {
      const saved = members.get(model.name);
      const directory = runDirectory(model.name);
      const publication = publishedState(directory);
      const manifest = publishedFile(directory, 'policy.json', publication);
      const config = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : {};
      const fastest = publication?.fastest;
      const runnable = generation => existsSync(publishedFile(directory, 'policy.onnx', publication, generation)) &&
        existsSync(publishedFile(directory, 'policy.json', publication, generation));
      const recent = publication?.latest ?? 'legacy';
      const bestDriver = fastest?.generation ?? (publication && bestOfficial(directory, publication)?.generation);
      const liveGeneration = bestDriver && runnable(bestDriver) ? bestDriver : runnable(recent) ? recent : null;
      members.set(model.name, { ...config, ...model, ...saved, settings: archivedSettings({ ...config.settings, ...saved?.settings }),
        hasPolicy: hasPublishedPolicy(directory), fastest: fastest ?? null, liveGeneration });
    }
    const models = new Map();
    for (const member of members.values()) {
      const id = modelOf(member);
      if (!models.has(id)) models.set(id, { id, label: member.modelLabel ?? id, members: [] });
      models.get(id).members.push(member);
    }
    for (const model of models.values()) model.members.sort((a, b) =>
      String(b.changes?.at(-1)?.time ?? b.name).localeCompare(String(a.changes?.at(-1)?.time ?? a.name)));
    return [...models.values()];
  }

  const api = {
    list, catalog,
    scheduler(all = list()) {
      const slots = slotLimit();
      const active = all.filter(job => job.slotOccupied);
      const queue = queuedJobs(all).map(job => ({ name: job.name, wait: queueWait(job, all) ||
        allocateTraining(job, active, slots).wait || '等待调度' }));
      return { slots, occupied: active.length, queue };
    },
    setSlots(slots) {
      if (!Number.isInteger(slots) || slots < 1 || slots > 4) throw new TypeError('本机训练槽须为 1 至 4。');
      mkdirSync(join(stateDir, 'preferences'), { recursive: true });
      writeJson(schedulerFile, { slots });
      api.advance();
      return api.scheduler();
    },
    savedFastestMode: name => savedJob(name)?.fastestOnly === true,
    owner: name => savedJob(name)?.modelId ?? name,
    legacy: name => !savedJob(name)?.modelId,
    registerImport(name, metadata) {
      if (!validRunName(name) || existsSync(jobFile(name))) throw conflict('模型任务编号已存在。');
      const c = metadata.config;
      const selection = requireSelection(c);
      const settings = validateSettings(archivedSettings(c.settings));
      const job = { name, createdAt: new Date().toISOString(), modelId: name, ...selection, steps: c.targetSteps - c.startSteps, learningRate: c.learningRate,
        seed: c.seed, policyMode: c.policyMode, settings, fixedInterval: c.fixedInterval ?? 0,
        targetRaces: c.targetRaces ?? 0, checkpointRaces: c.checkpointRaces ?? 0, autoRaceBudget: c.autoRaceBudget === true,
        automatic: c.automatic === true,
        device: c.device ?? 'cpu',
        course: c.course?.phase, focusSection: c.course?.focus, flyingStart: c.course?.flying,
        fastestOnly: c.fastestOnly === true, trainingSeconds: c.trainingSeconds, derivedFrom: c.derivedFrom,
        qualification: Boolean(c.evaluationPlan) || c.evaluationCruises?.length === 20, cores: c.cores ?? 1, imported: true };
      const segment = !job.automatic ? {} : { completedSegments: c.completedSegments,
        segmentProgress: job.targetRaces ? c.completedRaces - c.segmentStartRaces : metadata.steps - c.segmentStartSteps };
      const reason = job.automatic && job.targetRaces && metadata.steps - c.segmentStartSteps >= job.steps ? 'step-budget' :
        job.automatic ? c.stopReason : undefined;
      const log = [
        { event: 'start', steps: metadata.steps, startSteps: c.startSteps, targetSteps: c.targetSteps,
          completedRaces: c.completedRaces ?? 0, ...segment },
        { event: 'paused', steps: metadata.steps, completedRaces: c.completedRaces ?? 0, reason },
      ].map(row => JSON.stringify(row) + '\n').join('');
      const logPath = join(stateDir, name + '.log');
      writeFileSync(logPath, log, { flag: 'wx' });
      try {
        writeJson(jobFile(name), job);
      } catch (error) {
        unlinkSync(logPath);
        throw error;
      }
      return { name, ...selection, steps: metadata.steps, fixedInterval: job.fixedInterval, checkpointRaces: job.checkpointRaces,
        targetRaces: job.targetRaces, completedRaces: c.completedRaces ?? 0, automatic: job.automatic, ...segment };
    },
    advance() {
      if (!canAdvance()) return;
      const all = list();
      const slots = slotLimit();
      const occupying = all.filter(job => job.slotOccupied);
      for (const queued of queuedJobs(all)) {
        if (occupying.length >= slots) break;
        if (occupying.some(item => (queued.group && item.group === queued.group) ||
            sameModelId(modelOf(item), modelOf(queued))) || queueWait(queued, all)) continue;
        const job = savedJob(queued.name);
        const { allocation } = allocateTraining(job, occupying, slots);
        if (!allocation) continue;
        const continued = Boolean(job.pendingResume || !job.queued);
        launch({ ...job, ...job.pendingResume }, continued, job.pendingHistory, allocation);
        occupying.push({ ...job, status: 'starting', allocation });
      }
    },
    log(name) {
      if (!validRunName(name) || !existsSync(jobFile(name))) return null;
      const path = jobLog(name);
      return existsSync(path) ? path : null;
    },
    start(values, requestedName, derivedFrom) {
      const custom = values.customParameters === undefined ? null : validateCustomParameters(values.customParameters);
      const { seed, learningRate, cores = 1, qualification = false, policyMode = 'full',
        fixedInterval = 0, targetRaces = 0, checkpointRaces = 0, automatic = false, course, focusSection,
        device = 'cpu', flyingStart = false } = { ...values, ...custom?.launch };
      const trainingSeconds = values.trainingHours === undefined ? 0 : hoursToSeconds(values.trainingHours);
      const fastestOnly = Boolean(trainingSeconds || values.fastestOnly === true);
      if (trainingSeconds && (values.steps !== undefined || targetRaces || checkpointRaces || fixedInterval) || fastestOnly && qualification) {
        throw new TypeError('请选择一种训练量。最快成绩训练使用正式单场测跑。');
      }
      if (!['cpu', 'cuda'].includes(device)) throw new TypeError('请选择 CPU 或 CUDA。');
      if (course !== undefined && !['formal', 'foundation', 'drill', ...(derivedFrom ? ['refinement'] : [])].includes(course)) {
        throw new TypeError('请选择支持的训练课程。');
      }
      if (focusSection != null && (!['refinement', 'drill'].includes(course) || !Number.isSafeInteger(focusSection) || focusSection < 0) ||
          course === 'drill' && focusSection == null || typeof flyingStart !== 'boolean' || flyingStart && course !== 'drill') {
        throw new TypeError('弯道专项需要指定有效赛段，且可以选择带速起步。');
      }
      if (typeof automatic !== 'boolean' || automatic && (fixedInterval || checkpointRaces)) {
        throw new TypeError('自动训练使用与手动相同的一段训练量。');
      }
      if (custom && (fixedInterval || checkpointRaces)) throw new TypeError('自定义参数需要使用现行训练量配置。');
      if (custom && values.seeds?.length) throw new TypeError('自定义参数只使用一个种子。');
      const base = values.settings === undefined ? {} : values.settings;
      if (!base || typeof base !== 'object' || Array.isArray(base)) throw new TypeError('训练参数格式无效。');
      const overrides = { ...applySettingOverrides(base, custom?.settings ?? {}), ...(fastestOnly ? {
        evaluationInterval: 0, earlyPatience: 0, regressionPatience: 0, wallBudgetSeconds: 0,
      } : {}) };
      const selection = requireSelection(values);
      let resume = values.resume ?? '';
      let resumeGeneration = derivedFrom?.generation;
      let modelLabel;
      if (values.modelId !== undefined) {
        if (!validRunName(values.modelId)) throw new TypeError('请选择有效的训练模型。');
        const model = catalog().find(item => item.id === values.modelId);
        if (!model) throw new TypeError('找不到所选模型。');
        modelLabel = model.label;
        const members = model.members.filter(member => sameSelection(member, selection) && (member.hasPolicy || member.recoverable));
        const compatible = members.filter(member => member.hasPolicy &&
          contract(member.settings, policyMode) === contract(applySettingOverrides(member.settings, overrides), policyMode));
        const source = fastestOnly ? compatible.reduce((best, member) =>
          (member.fastest?.timeMs ?? Infinity) < (best?.fastest?.timeMs ?? Infinity) ? member : best, compatible[0]) : members[0];
        const exhausted = source?.automatic && ['time-budget', 'step-budget'].includes(source.stopReason);
        if (!fastestOnly && source && (!source.hasPolicy || !exhausted && ['paused', 'failed'].includes(source.status))) {
          throw conflict('此图车组合有可恢复的检查点，请在历史任务中继续该训练。');
        }
        if (fastestOnly && !source && members.some(member => member.hasPolicy)) {
          throw conflict('模型的驾驶协议与本次参数不一致，请沿用来源协议或新建模型。');
        }
        if (fastestOnly && !source && members.some(member => member.imported && member.recoverable)) {
          throw conflict('此图车有旧版导入检查点，请先从历史任务恢复。');
        }
        resume = source?.name ?? '';
        if (fastestOnly) resumeGeneration = source?.fastest?.generation;
      } else if (values.modelLabel !== undefined) {
        if (typeof values.modelLabel !== 'string' || !(modelLabel = values.modelLabel.trim()) || modelLabel.length > 80) {
          throw new TypeError('模型名称须为 1 至 80 个字符。');
        }
      }
      let parent;
      if (resume !== '') {
        if (!validRunName(resume) || !hasPublishedPolicy(runDirectory(resume))) throw new TypeError('请选择有效的来源模型。');
        if (fastestOnly && !resumeGeneration) resumeGeneration = publishedState(runDirectory(resume))?.fastest?.generation;
        const manifest = publishedFile(runDirectory(resume), 'policy.json', undefined, resumeGeneration);
        parent = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : defaultSelection;
      }
      const sourceProtocol = parent ? drivingSettings(archivedSettings(parent.settings)) : defaults;
      const settings = validateSettings(applySettingOverrides(sourceProtocol, overrides));
      if (settings.environments > 1 && (targetRaces || checkpointRaces || settings.demoEpochs)) {
        throw new TypeError('按局预算和参考模仿须用一个环境。');
      }
      const seeds = values.seeds?.length ? values.seeds : [seed];
      validateSeeds(seeds, values.modelId);
      if (!Number.isInteger(fixedInterval) || fixedInterval < 0 || fixedInterval > 1_000_000 ||
          fixedInterval % settings.nSteps || ((fixedInterval || checkpointRaces) && seeds.length > 1)) {
        throw new TypeError('固参训练只使用一个种子，保存间隔须为采样步数的整数倍。');
      }
      if (!raceCount(targetRaces) || !raceCount(checkpointRaces) || [targetRaces, checkpointRaces, fixedInterval].filter(Boolean).length > 1) {
        throw new TypeError('请选择一种训练量或保存间隔，局数须为 1 至 100000 的整数。');
      }
      const autoRaceBudget = targetRaces > 0 && values.steps === undefined;
      const steps = values.steps ?? (autoRaceBudget ? raceStepBudget(targetRaces, settings) :
        trainingSeconds || checkpointRaces ? settings.nSteps : undefined);
      if (!Number.isSafeInteger(steps) || steps < settings.nSteps || steps % settings.nSteps ||
          (!autoRaceBudget && (steps > 1_000_000 || steps * seeds.length > settings.groupStepBudget)) ||
          !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 || !validRate(learningRate) ||
          !Number.isInteger(cores) || cores < 1 || cores > 8 || typeof qualification !== 'boolean' ||
          (policyMode !== 'full' && !(derivedFrom && policyMode === 'speed'))) {
        throw new TypeError('检查步数、随机种子、学习率、核心数及来源模型。');
      }
      if (requestedName !== undefined && !validRunName(requestedName)) throw new TypeError('无效任务编号。');
      if (requestedName && existsSync(jobFile(requestedName))) return { name: requestedName };
      if (settings.demoEpochs && (policyMode !== 'full' || resume || selection.track !== 'village_R01' ||
          selection.kart !== 1587 || contract(settings, 'full') !== '9/1/true/true/true')) {
        throw new TypeError('按键模仿需从零开始。请在专业模式中载入「疾影 迅参考预设」，使用示范配套的图车、基础观察和单头动作。');
      }
      if (parent) {
        if (!sameSelection(selection, parent) || (parent.format && (['ppkdc-full-v1', 'ppkdc-full-v2'].includes(parent.format)) !== (policyMode === 'full')) ||
            contract(sourceProtocol, policyMode) !== contract(settings, policyMode)) {
          throw new TypeError('来源模型必须与训练的赛道、车型和控制模式一致。');
        }
      }
      const all = list();
      if (values.modelId) requireModelIdle(values.modelId, all);
      const name = requestedName ?? new Date().toISOString().replace(/[-:.TZ]/g, '') + '-' + randomUUID().slice(0, 8);
      const job = { name, createdAt: new Date().toISOString(), ...selection, steps, seed: seeds[0], learningRate, resume, cores, qualification, policyMode, settings, fixedInterval,
        targetRaces, checkpointRaces, autoRaceBudget, automatic, device };
      if (fastestOnly) job.fastestOnly = true;
      if (trainingSeconds) job.trainingSeconds = trainingSeconds;
      if (resume) job.resumeGeneration = resumeGeneration ?? publishedState(runDirectory(resume))?.latest ?? 'legacy';
      if (modelLabel) Object.assign(job, { modelId: values.modelId ?? name, modelLabel });
      const initialHistory = current => ({ id: current.name, fromStep: 0, fromRace: 0, settings: current.settings,
        learningRate: current.learningRate, targetRaces: current.targetRaces, steps: current.steps, trainingSeconds: current.trainingSeconds });
      if (derivedFrom) job.derivedFrom = derivedFrom;
      if (course) job.course = course;
      if (focusSection != null) job.focusSection = focusSection;
      if (flyingStart) job.flyingStart = true;
      if (seeds.length > 1) {
        job.group = name;
        job.groupOrder = 1;
        const order = nextOrder(all);
        const staged = [];
        try {
          for (const [index, groupSeed] of seeds.entries()) {
            const next = { ...job, name: index ? name + '-s' + (index + 1) : name,
              seed: groupSeed, queued: true, groupOrder: index + 1, queuedAt: Date.parse(job.createdAt), queueOrder: order + index };
            if (modelLabel) Object.assign(next, { modelId: next.name, modelLabel: modelLabel + ' · 种子 ' + groupSeed });
            next.pendingHistory = initialHistory(next);
            const file = jobFile(next.name);
            writeJson(file, next);
            staged.push(file);
          }
        } catch (error) {
          for (const file of staged) unlinkSync(file);
          throw error;
        }
        api.advance();
        return { name, modelId: name, waiting: savedJob(name).queued, queued: seeds.length - 1 };
      }
      return { ...enqueue(job, undefined, initialHistory(job)), queued: 0 };
    },
    derive(name, values) {
      if (!validRunName(name)) throw new TypeError('来源任务编号无效。');
      const current = existsSync(jobFile(name)) ? inspect(JSON.parse(readFileSync(jobFile(name), 'utf8'))) : null;
      if (current && (current.queued || current.slotOccupied)) {
        throw conflict('暂停来源任务后可从已验证封存派生。');
      }
      const directory = runDirectory(name);
      const publication = publishedState(directory);
      const refinement = values.course === 'refinement';
      const best = refinement ? publication?.foundation : publication?.fastest ?? publication?.champion;
      if (!best) throw conflict('此任务尚无通过验证的完赛封存。');
      const reference = JSON.parse(readFileSync(publishedFile(directory, 'policy.json', publication, best.generation), 'utf8'));
      const report = JSON.parse(readFileSync(publishedFile(directory, 'evaluation.json', publication, best.generation), 'utf8'));
      if (report.standard?.candidate.outcome !== 'finished' && best !== publication.champion) {
        throw conflict('派生需要已验证的正式完赛。');
      }
      const settings = { ...archivedSettings(reference.settings), demoEpochs: 0,
        ...(values.environments === undefined ? {} : { environments: values.environments }) };
      const previousRate = current?.learningRate ?? report.config.learningRate;
      return this.start({ ...reference, settings, resume: name, steps: values.steps ?? settings.nSteps,
        course: refinement ? 'refinement' : undefined, focusSection: values.focusSection,
        policyMode: reference.format === 'ppkdc-speed-v1' ? 'speed' : 'full',
        device: values.device ?? reference.trainingDevice ?? 'cpu',
        seed: values.seed ?? current?.seed ?? report.config.seed, cores: values.cores ?? current?.cores ?? 1,
        learningRate: values.learningRate ?? Math.max(0.000001, previousRate / 2), qualification: Boolean(report.evaluationPlan),
      }, undefined, { run: name, generation: best.generation, sourceRecord: best.record,
        priorSteps: current?.sealedSteps ?? report.steps, reason: current?.stopReason ?? 'manual' });
    },
    models() {
      if (!existsSync(runs)) return [];
      return readdirSync(runs, { withFileTypes: true }).flatMap(entry => {
        if (!entry.isDirectory() || !validRunName(entry.name)) return [];
        const files = filesForModel(entry.name);
        return files.length ? [{ name: entry.name, hasModel: true, recoverable: files.includes('checkpoint.zip') }] : [];
      });
    },
    removeModel(name, preflight = false) {
      if (!validRunName(name)) throw new TypeError('模型编号无效。');
      const dir = runDirectory(name);
      const task = jobFile(name);
      const log = jobLog(name);
      const hasRun = existsSync(dir) && lstatSync(dir).isDirectory();
      const hasTask = existsSync(task);
      const hasLog = existsSync(log);
      if (!hasRun && !hasTask && !hasLog) return false;
      const source = hasTask ? inspect(JSON.parse(readFileSync(task, 'utf8'))) : null;
      if (source?.queued || source?.slotOccupied || list().some(job =>
        sameModelId(job.resume, name) && (job.queued || job.slotOccupied))) {
        throw conflict('该模型正在使用，请先结束相关训练。');
      }
      if (preflight) return true;
      if (hasRun) {
        const removed = join(runs, '_deleted-model-' + randomUUID());
        renameSync(dir, removed);
        rmSync(removed, { recursive: true, force: true, maxRetries: 3 });
      }
      if (hasLog) unlinkSync(log);
      if (hasTask) unlinkSync(task);
      return true;
    },
    update(name, action, values) {
      if (!validRunName(name) || !existsSync(jobFile(name))) throw Object.assign(new Error('任务不存在。'), { statusCode: 404 });
      const job = JSON.parse(readFileSync(jobFile(name), 'utf8'));
      const current = inspect(job);
      if (action === 'cancel') {
        if ((!current.queued && !current.groupBlocking) || current.slotOccupied) throw conflict('仅排队项或阻塞同组的种子可以取消。');
        writeJson(jobFile(name), { ...job, queued: false, cancelled: true, pendingResume: undefined, pendingHistory: undefined });
        return { name, accepted: true };
      }
      if (action === 'pause') {
        if (current.status === 'pausing') return { name, accepted: true };
        if (current.status !== 'running' && !((job.automatic || job.fastestOnly) && current.status === 'evaluating') ||
            !existsSync(runDirectory(name))) throw conflict('当前还不能暂停。');
        writeFileSync(join(runDirectory(name), 'pause.request'), '');
        return { name, accepted: true };
      }
      if (!currentVersion(job)) throw conflict('请切换至训练任务所用的游戏端版本。');
      if (job.fastestOnly || values.fromBest === true) {
        if (!['paused', 'failed', 'complete', 'cancelled'].includes(current.status) || current.slotOccupied ||
            !hasPublishedPolicy(runDirectory(name))) throw conflict('此任务尚未封存可用模型，或仍在运行。');
        const budget = values.trainingHours !== undefined ? { trainingHours: values.trainingHours } : (job.targetRaces || job.checkpointRaces)
          ? { targetRaces: values.appendRaces || job.targetRaces || job.checkpointRaces }
          : { trainingHours: job.trainingSeconds ? job.trainingSeconds / 3600 : 1 };
        const resumed = this.start({ ...selectionOf(job), ...budget, settings: { ...archivedSettings(job.settings), demoEpochs: 0 },
          seed: job.seed, learningRate: values.learningRate ?? job.learningRate, cores: job.cores, device: job.device,
          automatic: Boolean(job.automatic), fastestOnly: true, course: job.course === 'refinement' ? 'formal' : job.course,
          focusSection: job.course === 'drill' ? job.focusSection : undefined, flyingStart: Boolean(job.flyingStart),
          ...(job.modelId ? { modelId: job.modelId } : { resume: name }) });
        if (job.group) writeJson(jobFile(name), { ...job, continuedAs: resumed.name });
        return resumed;
      }
      const completedRaceJob = current.status === 'complete' && !job.automatic && job.targetRaces > 0;
      if ((!['paused', 'failed', 'cancelled'].includes(current.status) && !completedRaceJob) || !current.recoverable || current.slotOccupied) {
        throw conflict('该任务尚未封存检查点，或已经结束。');
      }
      requireModelIdle(modelOf(job), list());
      const learningRate = values.learningRate ?? job.learningRate;
      if (!validRate(learningRate)) throw new TypeError('学习率超出支持范围。');
      const extra = values.appendSteps ?? 0;
      const extraRaces = values.appendRaces ?? 0;
      const targetRaces = extraRaces ? Math.max(job.targetRaces ?? 0, current.sealedRaces) + extraRaces : job.targetRaces ?? 0;
      if (completedRaceJob && current.sealedRaces >= job.targetRaces && !extraRaces) {
        throw new TypeError('请填写要追加的训练局数。');
      }
      if (!raceCount(extraRaces) || extraRaces && (!job.targetRaces || !raceCount(targetRaces))) {
        throw new TypeError('只有按局手动任务可追加训练局数。');
      }
      if ((job.automatic || job.fixedInterval || job.checkpointRaces) && (extra || extraRaces || learningRate !== job.learningRate)) {
        throw new TypeError('固参任务使用原学习率和保存间隔，请直接恢复。');
      }
      if (job.automatic && current.stopReason === 'time-budget') {
        throw new TypeError('已用完该种子的训练时长，请新建任务。');
      }
      const groupSteps = job.group ? list().filter(other => other.group === job.group).reduce((sum, other) => sum + other.steps, 0) : job.steps;
      if (!Number.isInteger(extra) || extra < 0 || extra % (job.settings?.nSteps ?? 256) ||
          (job.autoRaceBudget ? extra !== 0 : groupSteps + extra > (job.settings?.groupStepBudget ?? defaults.groupStepBudget))) {
        throw new TypeError('追加步数须与采样步数对齐，且不能超过总预算。');
      }
      const steps = job.autoRaceBudget ? raceStepBudget(targetRaces, job.settings) : job.steps + extra;
      if (targetRaces && (job.automatic ? current.stopReason === 'step-budget' :
        targetRaces > current.sealedRaces && current.progress >= steps)) {
        throw new TypeError(job.automatic ? '已用完原定步数，请新建任务并提高步数或改用按局预算。' :
          '已达到步数上限，请同时追加训练步数。');
      }
      return enqueue({ ...job, trainingThreads: job.trainingThreads ?? job.cores }, { steps, targetRaces, learningRate },
        extra || extraRaces || learningRate !== job.learningRate ? { id: randomUUID(), fromStep: current.sealedSteps,
          fromRace: current.sealedRaces, settings: job.settings, learningRate, targetRaces: targetRaces - current.sealedRaces,
          steps: extra || Math.max(0, steps - current.progress) } : undefined);
    },
  };
  return api;
}
