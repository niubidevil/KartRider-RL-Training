import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync, lstatSync,
} from 'node:fs';
import { join } from 'node:path';
import { defaultSelection, requireSelection, sameSelection, selectionOf } from './race-catalog.mjs';
import { contract, defaults, validateCustomParameters, validateSettings } from './training-settings.mjs';
import { gameRevision } from './game-version.mjs';
import { pinnedGameRevision, recordFrameMs } from './recording-format.mjs';

export const validRunName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,100}$/i.test(name);
export const sameModelId = (left, right) => validRunName(left) && validRunName(right) &&
  left.toLowerCase() === right.toLowerCase();
const validRate = rate => Number.isFinite(rate) && rate >= 0.000001 && rate <= 0.01;
const raceCount = count => Number.isInteger(count) && count >= 0 && count <= 100_000;
function raceStepBudget(races, settings) {
  const timeoutSteps = Math.ceil(settings.timeoutSeconds * 1000 / (recordFrameMs * settings.fullTicks));
  return Math.ceil(races * timeoutSteps / settings.nSteps) * settings.nSteps;
}
const modelFiles = new Set(['checkpoint.zip', 'policy.zip', 'policy.json', 'policy.onnx']);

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

export function trainingJobs(root, python, stateDir, runs = join(root, 'runs')) {
  mkdirSync(stateDir, { recursive: true });
  const jobFile = name => join(stateDir, name + '.json');
  const runDirectory = name => join(runs, name);
  const currentVersion = job => (job.gameRevision ?? pinnedGameRevision) === gameRevision;

  function filesForModel(name) {
    const dir = runDirectory(name);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true }).filter(file => file.isFile() && modelFiles.has(file.name)).map(file => file.name);
  }
  function selectionError(job) {
    if (!currentVersion(job)) return '请切换至训练任务所用的游戏端版本。';
    try { requireSelection(job); } catch (error) { return error.message; }
    return '';
  }

  function availableQueue(all) {
    const blocked = new Set(all.filter(job => job.status === 'failed' || job.status === 'paused' &&
      !(job.automatic && ['step-budget', 'time-budget'].includes(job.stopReason))).map(job => job.group));
    return all.filter(job => job.queued && !job.queueProblem && !blocked.has(job.group));
  }

  function inspect(job, omitted = () => false) {
    const logPath = join(stateDir, job.name + '.log');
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
    const running = processExists(job.pid);
    const pauseRequested = existsSync(join(runDirectory(job.name), 'pause.request'));
    const segmentReady = job.automatic && !running && last?.event === 'segment-ready';
    const paused = last?.event === 'paused' || segmentReady && pauseRequested;
    const queued = job.queued || (segmentReady && !!job.group && !paused);
    const queueProblem = queued ? selectionError(job) : '';
    const phase = queued ? 'queued' : complete ? 'complete' : paused ? (running ? 'pausing' : 'paused') : !running ? 'failed'
      : pauseRequested ? 'pausing' : evaluating ? 'evaluating' : 'running';
    const segment = latest.findLast(event => typeof event.completedSegments === 'number') ??
      events.findLast(event => typeof event.completedSegments === 'number' && event.steps <= sealedSteps);
    const changes = [];
    for (const event of events) {
      if (event.event === 'launch') {
        changes.push({ time: event.time, continued: event.continued, learningRate: event.learningRate });
      } else if (event.event === 'start' && changes.length) {
        changes.at(-1).step = event.steps;
      }
    }
    return {
      ...job, ...selectionOf(job), queued,
      progress: Math.min(job.automatic || job.fixedInterval || job.checkpointRaces ? Infinity : job.steps,
        Math.max(0, (update?.steps ?? start?.steps ?? sealedSteps) - (earlierStart?.startSteps ?? 0))),
      completedSegments: segment?.completedSegments ?? 0, segmentProgress: segment?.segmentProgress ?? 0,
      sealedSteps, completedRaces: update?.completedRaces ?? start?.completedRaces ?? sealedEvent?.completedRaces ?? episodes.length,
      sealedRaces: Math.max(start?.completedRaces ?? 0, sealedEvent?.completedRaces ?? 0),
      status: phase, recoverable: existsSync(join(runDirectory(job.name), 'checkpoint.zip')),
      versionReady: currentVersion(job), queueProblem,
      stepsPerSecond: metrics?.stepsPerSecond, sessionSeconds: metrics?.sessionSeconds,
      episodes: episodes.slice(-120),
      bestEpisode: episodes.filter(event => event.outcome === 'finished' &&
        !omitted(event.raceRecord && 'local~' + job.name + '~' + event.raceRecord))
        .reduce((best, race) => !best || race.timeMs < best.timeMs ? race : best, null),
      periodic: events.filter(event => event.event === 'periodic').slice(-120),
      demonstration: events.findLast(event => event.event === 'demonstration'),
      stopReason: complete || paused ? last.reason : undefined,
      updates: updates.slice(-120),
      changes,
      error: phase === 'failed' ? messages.slice(-24).join('\n') || '训练进程提前结束。' : queueProblem,
    };
  }

  function list(omitted) {
    return readdirSync(stateDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json') && validRunName(entry.name.slice(0, -5)))
      .map(entry => inspect(JSON.parse(readFileSync(join(stateDir, entry.name), 'utf8')), omitted))
      .sort((a, b) => b.name.localeCompare(a.name));
  }

  function idle() {
    if (list().some(job => ['running', 'pausing', 'evaluating'].includes(job.status))) {
      throw conflict('本机训练槽正在使用。');
    }
  }

  function launch(job, continued) {
    const reason = selectionError(job);
    if (reason) throw conflict(reason);
    const directory = runDirectory(job.name);
    const args = ['-u', join(root, 'training', 'train.py'), '--output', directory, '--cores', String(job.cores)];
    args.push('--learning-rate', String(job.learningRate));
    if (job.fixedInterval) args.push('--checkpoint-interval', String(job.fixedInterval));
    if (job.automatic && job.group) args.push('--yield-segment');
    if (continued) {
      args.push('--continue-session', '--total-training-steps', String(job.steps));
      if (job.targetRaces) args.push('--total-training-races', String(job.targetRaces));
      const oldPause = join(directory, 'pause.request');
      if (existsSync(oldPause)) unlinkSync(oldPause);
    } else {
      args.push('--steps', String(job.steps), '--seed', String(job.seed), '--policy-mode', job.policyMode ?? 'speed');
      if (job.targetRaces) args.push('--target-races', String(job.targetRaces));
      if (job.checkpointRaces) args.push('--checkpoint-races', String(job.checkpointRaces));
      if (job.autoRaceBudget) args.push('--auto-race-budget');
      if (job.automatic) args.push('--automatic');
      args.push('--track', job.track, '--kart', String(job.kart));
      if (job.settings) args.push('--settings', JSON.stringify(job.settings));
      if (job.resume) args.push('--resume', join(runDirectory(job.resume), 'policy.zip'));
      if (job.qualification) args.push('--qualification');
    }
    const logPath = join(stateDir, job.name + '.log');
    const handle = openSync(logPath, 'a');
    try {
      writeFileSync(handle, JSON.stringify({
        event: 'launch', time: new Date().toISOString(), continued, learningRate: job.learningRate,
      }) + '\n');
      const child = spawn(python, args, { cwd: root, windowsHide: true, detached: true, stdio: ['ignore', handle, handle] });
      child.on('error', error => writeFileSync(logPath, String(error) + '\n', { flag: 'a' }));
      child.unref();
      writeJson(jobFile(job.name), { ...job, queued: false, pid: child.pid ?? null });
    } finally {
      closeSync(handle);
    }
    return { name: job.name };
  }

  return {
    list,
    registerImport(name, metadata) {
      if (!validRunName(name) || existsSync(jobFile(name))) throw conflict('模型任务编号已存在。');
      const c = metadata.config;
      const selection = requireSelection(c);
      const settings = validateSettings(c.settings);
      const job = { name, ...selection, steps: c.targetSteps - c.startSteps, learningRate: c.learningRate,
        seed: c.seed, policyMode: c.policyMode, settings, fixedInterval: c.fixedInterval ?? 0,
        targetRaces: c.targetRaces ?? 0, checkpointRaces: c.checkpointRaces ?? 0, autoRaceBudget: c.autoRaceBudget === true,
        automatic: c.automatic === true,
        qualification: c.evaluationCruises?.length === 20, cores: c.cores ?? 1, imported: true };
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
      const all = list();
      if (all.some(job => ['running', 'pausing', 'evaluating'].includes(job.status))) return;
      const queued = availableQueue(all)
        .sort((a, b) => a.completedSegments - b.completedSegments || a.groupOrder - b.groupOrder)[0];
      if (!queued) return;
      const job = JSON.parse(readFileSync(jobFile(queued.name), 'utf8'));
      launch(job, !job.queued);
    },
    log(name) {
      if (!validRunName(name) || !existsSync(jobFile(name))) return null;
      const path = join(stateDir, name + '.log');
      return existsSync(path) ? path : null;
    },
    start(values, requestedName) {
      const custom = values.customParameters === undefined ? null : validateCustomParameters(values.customParameters);
      const { seed, learningRate, resume = '', cores = 1, qualification = false, policyMode = 'full',
        fixedInterval = 0, targetRaces = 0, checkpointRaces = 0, automatic = false } = { ...values, ...custom?.launch };
      if (typeof automatic !== 'boolean' || automatic && (fixedInterval || checkpointRaces)) {
        throw new TypeError('自动训练使用与手动相同的一段训练量。');
      }
      if (custom && (fixedInterval || checkpointRaces)) throw new TypeError('自定义参数需要使用现行训练量配置。');
      if (custom && values.seeds?.length) throw new TypeError('自定义参数只使用一个种子。');
      const base = values.settings === undefined ? {} : values.settings;
      if (!base || typeof base !== 'object' || Array.isArray(base)) throw new TypeError('训练参数格式无效。');
      const settings = validateSettings({ ...base, ...custom?.settings });
      const seeds = values.seeds?.length ? values.seeds : [seed];
      if (!Array.isArray(seeds) || !seeds.length || seeds.length > 8 || new Set(seeds).size !== seeds.length ||
          !seeds.every(value => Number.isInteger(value) && value >= 0 && value < 2 ** 32)) throw new TypeError('请输入 1 至 8 个不同的随机种子。');
      if (!Number.isInteger(fixedInterval) || fixedInterval < 0 || fixedInterval > 1_000_000 ||
          fixedInterval % settings.nSteps || ((fixedInterval || checkpointRaces) && seeds.length > 1)) {
        throw new TypeError('固参训练只使用一个种子，保存间隔须为采样步数的整数倍。');
      }
      if (!raceCount(targetRaces) || !raceCount(checkpointRaces) || [targetRaces, checkpointRaces, fixedInterval].filter(Boolean).length > 1) {
        throw new TypeError('请选择一种训练量或保存间隔，局数须为 1 至 100000 的整数。');
      }
      const autoRaceBudget = targetRaces > 0 && values.steps === undefined;
      const steps = values.steps ?? (autoRaceBudget ? raceStepBudget(targetRaces, settings) : checkpointRaces ? settings.nSteps : undefined);
      if (!Number.isSafeInteger(steps) || steps < settings.nSteps || steps % settings.nSteps ||
          (!autoRaceBudget && (steps > 1_000_000 || steps * seeds.length > settings.groupStepBudget)) ||
          !Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 || !validRate(learningRate) ||
          !Number.isInteger(cores) || cores < 1 || cores > 8 || typeof qualification !== 'boolean' ||
          policyMode !== 'full' ||
          (resume !== '' && (!validRunName(resume) || !existsSync(join(runDirectory(resume), 'policy.zip'))))) {
        throw new TypeError('检查步数、随机种子、学习率、核心数及来源模型。');
      }
      if (requestedName !== undefined && !validRunName(requestedName)) throw new TypeError('无效任务编号。');
      if (requestedName && existsSync(jobFile(requestedName))) return { name: requestedName };
      const selection = requireSelection(values);
      if (settings.demoEpochs && (policyMode !== 'full' || resume || selection.track !== 'village_R01' ||
          selection.kart !== 1587 || contract(settings, 'full') !== '9/1/true/true/true')) {
        throw new TypeError('按键模仿仅用于城镇高速公路 / 疾影 迅，从零开始、引擎 9、全控 1 帧并开启瞬时加速。');
      }
      if (resume) {
        const manifest = join(runDirectory(resume), 'policy.json');
        const parent = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : defaultSelection;
        if (!sameSelection(selection, parent) || (parent.format && (parent.format === 'ppkdc-full-v1') !== (policyMode === 'full')) ||
            contract(parent.settings ?? defaults, policyMode) !== contract(settings, policyMode)) {
          throw new TypeError('来源模型必须与训练的赛道、车型和控制模式一致。');
        }
      }
      idle();
      if (availableQueue(list()).length) throw conflict('已有多种子任务待执行。');
      const name = requestedName ?? new Date().toISOString().replace(/[-:.TZ]/g, '') + '-' + randomUUID().slice(0, 8);
      const job = { name, ...selection, steps, seed: seeds[0], learningRate, resume, cores, qualification, policyMode, settings, fixedInterval,
        targetRaces, checkpointRaces, autoRaceBudget, automatic };
      if (seeds.length > 1) {
        job.group = name;
        job.groupOrder = 1;
        const staged = [];
        try {
          for (const [index, groupSeed] of seeds.entries()) {
            const next = { ...job, name: index ? name + '-s' + (index + 1) : name,
              seed: groupSeed, queued: true, groupOrder: index + 1 };
            const file = jobFile(next.name);
            writeJson(file, next);
            staged.push(file);
          }
        } catch (error) {
          for (const file of staged) unlinkSync(file);
          throw error;
        }
      }
      return { ...launch(job, false), queued: seeds.length - 1 };
    },
    models() {
      if (!existsSync(runs)) return [];
      return readdirSync(runs, { withFileTypes: true }).flatMap(entry => {
        if (!entry.isDirectory() || !validRunName(entry.name)) return [];
        const files = filesForModel(entry.name);
        return files.length ? [{ name: entry.name, hasModel: true, recoverable: files.includes('checkpoint.zip') }] : [];
      });
    },
    removeModel(name) {
      if (!validRunName(name)) throw new TypeError('模型编号无效。');
      const dir = runDirectory(name);
      const files = filesForModel(name);
      if (!files.length) return false;
      const source = existsSync(jobFile(name)) ? inspect(JSON.parse(readFileSync(jobFile(name), 'utf8'))) : null;
      if (source?.queued || processExists(source?.pid) || list().some(job =>
        sameModelId(job.resume, name) && ['queued', 'running', 'pausing', 'evaluating'].includes(job.status))) {
        throw conflict('该模型正在使用，请先结束相关训练。');
      }
      for (const file of files) unlinkSync(join(dir, file));
      return true;
    },
    update(name, action, values) {
      if (!validRunName(name) || !existsSync(jobFile(name))) throw Object.assign(new Error('任务不存在。'), { statusCode: 404 });
      const job = JSON.parse(readFileSync(jobFile(name), 'utf8'));
      const current = inspect(job);
      if (action === 'pause') {
        if (current.status === 'pausing') return { name, accepted: true };
        if (current.status !== 'running' && !(job.automatic && current.status === 'evaluating') ||
            !existsSync(runDirectory(name))) throw conflict('当前还不能暂停。');
        writeFileSync(join(runDirectory(name), 'pause.request'), '');
        return { name, accepted: true };
      }
      const completedRaceJob = current.status === 'complete' && !job.automatic && job.targetRaces > 0;
      if ((!['paused', 'failed'].includes(current.status) && !completedRaceJob) || !current.recoverable || processExists(job.pid)) {
        throw conflict('该任务尚未封存检查点，或已经结束。');
      }
      idle();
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
      return launch({ ...job, steps, targetRaces, learningRate }, true);
    },
  };
}
