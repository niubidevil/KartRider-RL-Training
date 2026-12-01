import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSelection, sameSelection } from './race-catalog.mjs';
import { archivedSettings, defaults, schema, validateSettings } from './training-settings.mjs';

const openPhases = new Set(['running', 'pausing', 'evaluating']);
const goChatEndpoint = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
const providerPresets = new Set(['cc-switch', 'opencode-go', 'openai']);
const rateOk = value => Number.isFinite(value) && value >= 0.000001 && value <= 0.01;
const modelId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,60}$/i.test(value);
function checkParameter(key) {
  if (key !== 'learningRate' && (!Object.hasOwn(schema, key) || !schema[key].llm)) throw new TypeError('该参数未开放给模型调优。');
}

function loadFile(file, fallback) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback;
}

function usableProvider(provider) {
  try {
    const endpoint = new URL(provider.endpoint);
    return modelId(provider.id) && typeof provider.model === 'string' && provider.model.length > 0 &&
      !endpoint.username && !endpoint.password &&
      (endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1')) &&
      (!provider.keyEnv || /^[A-Z][A-Z0-9_]*$/.test(provider.keyEnv));
  } catch {
    return false;
  }
}

export function createTuner(directory, jobs, { fetcher = fetch, timeoutMs = 25_000 } = {}) {
  mkdirSync(directory, { recursive: true });
  const settingsPath = join(directory, 'providers.json');
  const statePath = join(directory, 'state.json');
  const state = loadFile(statePath, {
    provider: '', generation: 0, proposal: null, pairs: [], events: [],
    auto: { rounds: 0, steps: 2048 },
  });
  let pendingRequest;
  let ticking = false;
  const providers = () => loadFile(settingsPath, []).filter(usableProvider);
  const sessionKeys = new Map();
  const sessionId = 'ppkdc-' + randomUUID();
  const configuredKey = provider => sessionKeys.get(provider.id) || (provider.keyEnv && process.env[provider.keyEnv]) || '';

  function save() {
    const temporary = statePath + '.tmp';
    writeFileSync(temporary, JSON.stringify(state), { encoding: 'utf8' });
    renameSync(temporary, statePath);
  }

  function log(event, detail = {}) {
    state.events.push({ time: new Date().toISOString(), event, ...detail });
    save();
  }

  function status() {
    return {
      provider: state.provider, generation: state.generation, proposal: state.proposal,
      pairs: state.pairs, events: state.events.slice(-40), auto: state.auto, requesting: Boolean(pendingRequest),
      learningRateLocked: state.learningRateLocked === true,
      providers: providers().map(provider => ({
        id: provider.id, model: provider.model, endpoint: provider.endpoint, keyEnv: provider.keyEnv ?? '',
        preset: provider.preset ?? (provider.endpoint === goChatEndpoint ? 'opencode-go' : 'openai'),
        ready: !provider.keyEnv || Boolean(configuredKey(provider)),
        sessionKey: sessionKeys.has(provider.id),
      })),
    };
  }

  function invalidateProposal() {
    state.generation += 1;
    state.proposal = null;
    pendingRequest?.abort();
    pendingRequest = undefined;
  }

  function switchProvider(id) {
    if (!providers().some(provider => provider.id === id)) throw new TypeError('请选择已有的模型提供方。');
    if (state.provider !== id) {
      const previous = state.provider;
      state.provider = id;
      invalidateProposal();
      log('switched', { from: previous, to: id });
    }
    return status();
  }

  function saveProvider(input) {
    if (!input || ['id', 'model', 'endpoint', 'preset', 'keyEnv', 'apiKey'].some(field => typeof input[field] !== 'string')) {
      throw new TypeError('模型配置字段无效。');
    }
    const { preset } = input;
    const id = input.id.trim();
    const apiKey = input.apiKey.trim();
    const keyEnv = input.keyEnv.trim() || (preset === 'opencode-go' ? 'OPENCODE_API_KEY'
      : apiKey ? 'PPKDC_LLM_' + id.toUpperCase().replaceAll('-', '_') + '_API_KEY' : '');
    const entry = { id, model: input.model.trim(), endpoint: input.endpoint.trim(), preset, ...(keyEnv ? { keyEnv } : {}) };
    if (!providerPresets.has(preset) || !usableProvider(entry) || entry.model.length > 200 || entry.endpoint.length > 1000 ||
        apiKey.length > 2048 || /[^!-~]/.test(apiKey)) {
      throw new TypeError('请检查标识、模型名、HTTPS 或本机地址及密钥格式。');
    }
    const endpoint = new URL(entry.endpoint);
    if (endpoint.hash || [...endpoint.searchParams.keys()].some(key => /^(?:api[-_]?key|key|(?:access[-_]?)?token|secret|signature|password|auth)$/i.test(key)) ||
        (preset === 'opencode-go' && endpoint.href !== goChatEndpoint) ||
        (preset === 'cc-switch' && (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' ||
          endpoint.pathname !== '/v1/chat/completions'))) {
      throw new TypeError('请使用该接入方式的完整地址，密钥填入独立字段。');
    }
    const saved = loadFile(settingsPath, []);
    const previous = saved.find(provider => provider?.id === id);
    if (input.profile ? input.profile !== id || !previous : previous) {
      throw Object.assign(new Error('该配置标识已存在或已变更，请重新选择要编辑的提供方。'), { statusCode: 409 });
    }
    const changed = previous?.model !== entry.model || previous?.endpoint !== entry.endpoint ||
      previous?.keyEnv !== entry.keyEnv || previous?.preset !== entry.preset;
    if (changed) {
      const temporary = settingsPath + '.tmp';
      writeFileSync(temporary, JSON.stringify([...saved.filter(provider => provider?.id !== id), entry], null, 2) + '\n', 'utf8');
      renameSync(temporary, settingsPath);
      if (previous?.endpoint !== entry.endpoint || previous?.keyEnv !== entry.keyEnv) sessionKeys.delete(id);
    }
    if (apiKey) sessionKeys.set(id, apiKey);
    if (state.provider === id && (changed || apiKey)) {
      invalidateProposal();
      log('provider-configured', { provider: id });
    }
    return { id };
  }

  function availableProvider(id) {
    const provider = providers().find(entry => entry.id === id);
    const key = provider ? configuredKey(provider) : '';
    if (!provider || (provider.keyEnv && !key)) throw new TypeError('请配置并选择可用的模型提供方。');
    return { provider, key };
  }

  async function requestProposal({ provider, key }, task, signal) {
    const parameter = task.parameter ?? 'learningRate';
    const instruction = parameter === 'learningRate'
      ? '仅返回 JSON 对象，字段 learningRate（0.000001 到 0.01 的数值）、hypothesis、evidence。只改变学习率。'
      : `仅返回 JSON 对象，字段 value、hypothesis、evidence。只变更 ${parameter}，范围与约束见输入。`;
    const sessionHeaders = provider.endpoint === goChatEndpoint || provider.preset === 'cc-switch'
      ? { 'user-agent': 'PPKDC', 'x-opencode-session': sessionId + '-' + provider.id }
      : {};
    const response = await fetcher(provider.endpoint, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', ...sessionHeaders, ...(key ? { authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: 'system', content: '你负责卡丁车 PPO 对照实验。' + instruction + '给出中文假设和数据依据，兼顾完赛、碰撞和耗时。' },
          { role: 'user', content: JSON.stringify(task) },
        ],
      }),
    });
    if (!response.ok) throw new Error('模型提供方返回 HTTP ' + response.status);
    let data;
    let proposal;
    try {
      data = await response.json();
      const raw = data.choices?.[0]?.message?.content;
      proposal = typeof raw === 'string' ? JSON.parse(raw) : null;
    } catch {
      throw new TypeError('模型提供方没有返回可解析的 JSON 提案。');
    }
    const value = parameter === 'learningRate' ? proposal?.learningRate : proposal?.value;
    if (!proposal || !Number.isFinite(value) || value === (task.controlValue ?? task.controlLearningRate) ||
        (parameter === 'learningRate' && !rateOk(value)) ||
        Object.keys(proposal).some(key => !['hypothesis', 'evidence', parameter === 'learningRate' ? 'learningRate' : 'value'].includes(key)) ||
        !['hypothesis', 'evidence'].every(field => typeof proposal[field] === 'string' &&
          proposal[field].trim() && proposal[field].length <= 1000)) {
      throw new TypeError('模型提案未通过结构或单变量检查。');
    }
    if (parameter !== 'learningRate') {
      const candidate = validateSettings({ ...task.controlSettings, [parameter]: value });
      if (task.stepsPerGroup % candidate.nSteps) throw new TypeError('候选采样步数未与双方实验步数对齐。');
    }
    const reportedModel = typeof data.model === 'string' && data.model.length <= 200 ? data.model : undefined;
    const billingSource = data.usage?.opencode?.billing_source;
    return { proposal, reportedModel, billingSource: ['go', 'go-plus', 'go-teams', 'free', 'balance', 'byok'].includes(billingSource) ? billingSource : undefined };
  }

  async function checkProvider(id) {
    const access = availableProvider(id);
    const { reportedModel, billingSource } = await requestProposal(access, {
      track: 'village_R01', car: 373, parent: '', controlLearningRate: 0.0003, stepsPerGroup: 256,
      recent: [{ name: 'synthetic-check', learningRate: 0.0003, steps: 256,
        baseline: { completed: 2, total: 2, crashes: 0, medianMs: 223_000, outcomes: { finished: 2 } },
        candidate: { completed: 1, total: 2, crashes: 1, medianMs: 206_000, outcomes: { finished: 1, stalled: 1 } },
        slowerSections: [{ lap: 2, section: 53, medianDeltaMs: 256, pairedRaces: 1 }] }],
      priorTrials: [],
    }, AbortSignal.timeout(timeoutMs));
    return { id: access.provider.id, model: access.provider.model,
      ...(reportedModel ? { reportedModel } : {}), ...(billingSource ? { billingSource } : {}) };
  }

  async function suggest(runs, champion, steps = 2048, target = defaultSelection, parameter = 'learningRate') {
    checkParameter(parameter);
    if (state.learningRateLocked) throw Object.assign(new Error('人工锁定了学习率，请先解锁。'), { statusCode: 409 });
    const access = availableProvider(state.provider);
    const { provider } = access;
    if (!Number.isInteger(steps) || steps < 256 || steps > 8192 || steps % 256) throw new TypeError('调参试验步数超出范围。');
    if (pendingRequest) throw Object.assign(new Error('当前已有模型在分析。'), { statusCode: 409 });
    const startingModel = runs.find(run => run.name === champion?.name) ?? runs.find(run => run.hasPolicy);
    const parent = startingModel?.name ?? '';
    const rate = startingModel?.config.learningRate ?? 0.0003;
    const settings = validateSettings({ ...(startingModel ? archivedSettings(startingModel.config.settings) : defaults), demoEpochs: 0,
      evaluationInterval: 0, earlyPatience: 0, wallBudgetSeconds: 0, groupStepBudget: Math.max(steps, defaults.groupStepBudget) });
    if (steps % settings.nSteps) throw new TypeError('实验步数须与来源模型采样步数对齐。');
    const controlValue = parameter === 'learningRate' ? rate : settings[parameter];
    const controller = new AbortController();
    pendingRequest = controller;
    const generation = ++state.generation;
    state.proposal = null;
    log('requested', { provider: provider.id, generation });
    try {
      const recent = runs.slice(0, 8).map(run => ({
        name: run.name, learningRate: run.config.learningRate, steps: run.steps,
        baseline: run.baselineSummary, candidate: run.candidateSummary, slowerSections: run.slowerSections ?? [],
      }));
      const { proposal } = await requestProposal(access, {
        track: target.track, car: target.kart, parent, controlLearningRate: rate, stepsPerGroup: steps, recent,
        parameter, controlValue, controlSettings: settings, limits: schema[parameter],
        priorTrials: state.pairs.filter(pair => sameSelection(pair.proposal, target)).slice(-6).map(pair => ({
          control: pair.control, candidate: pair.candidate, parameter: pair.proposal.parameter ?? 'learningRate',
          value: pair.proposal.value ?? pair.proposal.learningRate,
        })),
      }, AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]));
      if (generation !== state.generation) return { discarded: true };
      state.proposal = {
        id: randomUUID().replaceAll('-', ''), provider: provider.id, generation, parent, ...target,
        controlRate: rate, learningRate: proposal.learningRate ?? rate, steps,
        parameter, controlValue, value: proposal.value ?? proposal.learningRate, settings,
        policyMode: startingModel?.config.policyMode ?? 'speed',
        hypothesis: proposal.hypothesis, evidence: proposal.evidence,
      };
      log('proposed', { proposal: state.proposal });
      return status();
    } catch (error) {
      if (generation !== state.generation) return { discarded: true };
      log('proposal-failed', { provider: provider.id, error: error.message });
      throw error;
    } finally {
      if (pendingRequest === controller) pendingRequest = undefined;
    }
  }

  function approve(id, debitAutomaticRound = false) {
    const proposal = state.proposal;
    if (!proposal || proposal.id !== id || proposal.generation !== state.generation) {
      throw Object.assign(new Error('提案已过期，请重新分析。'), { statusCode: 409 });
    }
    if (state.pairs.some(pair => !pair.done)) {
      throw Object.assign(new Error('上一轮对照实验仍在进行。'), { statusCode: 409 });
    }
    state.pairs.push({ proposal, control: null, candidate: null, done: false });
    state.proposal = null;
    if (debitAutomaticRound) state.auto.rounds -= 1;
    log('approved', { id });
    return status();
  }

  async function advance(runs, champion) {
    if (ticking) return;
    ticking = true;
    try {
      const current = jobs.list();
      if (current.some(job => openPhases.has(job.status) || job.queued)) return;
      const pair = state.pairs.find(entry => !entry.done);
      if (pair) {
        for (const [side, rate] of [['control', pair.proposal.controlRate], ['candidate', pair.proposal.learningRate]]) {
          if (!pair[side]) {
            pair[side] = jobs.start({
              steps: pair.proposal.steps, seed: 17, learningRate: rate,
              track: pair.proposal.track, kart: pair.proposal.kart,
              resume: pair.proposal.parent, qualification: true, policyMode: pair.proposal.policyMode,
              settings: side === 'candidate' && pair.proposal.parameter && pair.proposal.parameter !== 'learningRate'
                ? { ...pair.proposal.settings, [pair.proposal.parameter]: pair.proposal.value } : pair.proposal.settings,
            }, 'llm-' + pair.proposal.id + '-' + side).name;
            log('dispatched', { run: pair[side], side });
            return;
          }
          const job = current.find(entry => entry.name === pair[side]);
          if (job?.status === 'paused') return;
          if (job?.status !== 'complete') {
            pair.done = true;
            pair.failure = side + ' 组未完成';
            log('trial-failed', { id: pair.proposal.id, side });
            return;
          }
        }
        pair.done = true;
        log('trial-complete', { control: pair.control, candidate: pair.candidate });
      } else if (state.auto.rounds > 0 && !pendingRequest && !state.learningRateLocked) {
        const budget = state.auto;
        const result = await suggest(runs, champion, budget.steps, budget.target, budget.parameter);
        if (result.proposal && state.auto === budget) approve(result.proposal.id, true);
      }
    } catch (error) {
      state.auto.rounds = 0;
      log('scheduler-error', { error: error.message });
    } finally {
      ticking = false;
    }
  }

  return {
    status, saveProvider, switchProvider, checkProvider, suggest, approve, advance,
    setLearningRateLocked(locked) {
      if (typeof locked !== 'boolean') throw new TypeError('无效的学习率锁状态。');
      if (locked !== (state.learningRateLocked === true)) {
        state.learningRateLocked = locked;
        if (locked) invalidateProposal();
        log('learning-rate-lock', { locked });
      }
      return status();
    },
    automatic(rounds, steps, target, parameter = 'learningRate') {
      checkParameter(parameter);
      if (!Number.isInteger(rounds) || rounds < 0 || rounds > 5 ||
          !Number.isInteger(steps) || steps < 256 || steps > 8192 || steps % 256) {
        throw new TypeError('自动调参最多五轮，每组训练 256 至 8,192 步。');
      }
      if (rounds && state.learningRateLocked) throw Object.assign(new Error('人工锁定了学习率，请先解锁。'), { statusCode: 409 });
      if (!rounds) invalidateProposal();
      state.auto = { rounds, steps, ...(target ? { target } : {}), ...(parameter === 'learningRate' ? {} : { parameter }) };
      log('automation-setting', state.auto);
      return status();
    },
  };
}
