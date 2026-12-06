import { createHash, randomUUID } from 'node:crypto';
import { access, constants, copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { keyRecording, validateRecording } from './recording-format.mjs';
import { recordingProtocol } from './protocol.mjs';
import { committedBatchStep, committedRecord, publishedFile, publishedRecords, recordFile } from './publication.mjs';
import { standardScenario } from './race-scenarios.mjs';
import { recordedTechniqueScores } from './technique-metrics.mjs';

const runName = '[a-z0-9][a-z0-9_-]{0,100}';
const evaluationName = /^eval-(?:\d{12}-)?\d{3}(?:-[a-f0-9]{8})?$/;
const local = new RegExp('^local~(' + runName + ')~((?:(?:train|probe|verify)-[0-9]{12}|(?:eval|baseline)-(?:[0-9]{12}-)?[0-9]{3})(?:-[a-f0-9]{8})?)$', 'i');
const legacy = new RegExp('^legacy~(' + runName + ')~([0-9]{1,3})$', 'i');
const imported = /^import~([a-f0-9]{64})$/;
const isRun = new RegExp('^' + runName + '$', 'i');

async function entries(directory) {
  return readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function read(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function ifMissing(error) {
  if (error.code !== 'ENOENT') throw error;
}

async function writeJson(path, value, original) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx' });
    if (original) await utimes(temporary, original.atime, original.mtime);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const defaultRetention = { maxRecords: null, finishedOnly: false };
const topTen = { maxRecords: 10, finishedOnly: true, ranked: true };

function raceGroup(record) {
  const c = record.configuration;
  return JSON.stringify(record.raceProtocol?.id ?? [c.gameRevision, c.track, c.trackHash, c.kart, c.kartHash,
    c.raceMode, c.laps, c.engineGrade, c.startBoost, c.nitroInventory]);
}

function isRankable(entry, record) {
  if (record.outcome !== 'finished' || record.durationMs <= 0 || record.configuration.practice ||
      (record.scenario && record.scenario !== standardScenario.id) ||
      (record.completedLaps != null && record.configuration.laps != null &&
        record.completedLaps !== record.configuration.laps)) return false;
  if (!entry.run) return record.verified === true || record.importInfo?.source === 'kartsim-train-reference';
  if (record.stage === 'diagnostic') return record.scenario === standardScenario.id && Boolean(record.diagnostic);
  return record.stage === 'evaluation' && (legacy.test(entry.id) ||
    evaluationName.test(entry.id.split('~').at(-1)));
}
function validRetention(input) {
  const { maxRecords, finishedOnly } = input ?? {};
  if ((maxRecords !== null && (!Number.isSafeInteger(maxRecords) || maxRecords < 1)) ||
      typeof finishedOnly !== 'boolean') {
    throw new TypeError('保存上限须为空或正整数。');
  }
  return { maxRecords, finishedOnly };
}

export function normalizeRaceRecord(input, stage = 'import') {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      (input.format !== undefined && input.format !== 'ppkdc-key-edges-v1')) throw new TypeError('不支持的单局记录格式。');
  const duration = validateRecording(input);
  const protocol = recordingProtocol(input);
  const c = input.configuration;
  if (!/^[a-z0-9_-]{1,95}$/i.test(c.track) || c.kart < 1 ||
      (c.gameRevision != null && !/^[a-f0-9]{40}$/i.test(c.gameRevision)) ||
      (c.laps != null && (!Number.isInteger(c.laps) || c.laps < 1 || c.laps > 99)) ||
      (c.raceMode != null && !/^[a-z0-9_-]{1,60}$/i.test(c.raceMode))) {
    throw new TypeError('图车、游戏版本或圈数无效。');
  }
  const configuration = {
    track: c.track, kart: c.kart, engineGrade: c.engineGrade, physicsFrameMs: c.physicsFrameMs,
    laps: c.laps ?? null, gameRevision: c.gameRevision ?? null, raceMode: c.raceMode ?? null,
    ...Object.fromEntries(['trackHash', 'kartHash'].filter(key => /^[a-f0-9]{64}$/.test(c[key] ?? ''))
      .map(key => [key, c[key]])),
    ...(Number.isFinite(c.controlMs) ? { controlMs: c.controlMs } : {}),
    ...(Number.isFinite(c.cruise) ? { cruise: c.cruise } : {}),
    ...(typeof c.startBoost === 'boolean' ? { startBoost: c.startBoost } : {}),
    ...(typeof c.nitroInventory === 'boolean' ? { nitroInventory: c.nitroInventory } : {}),
    ...(typeof c.assetName === 'string' ? { assetName: c.assetName.slice(0, 100) } : {}),
    ...(c.practice ? { practice: { kind: c.practice.kind, seed: c.practice.seed, section: c.practice.section,
      ...(c.practice.flying ? { flying: true } : {}) } } : {}),
  };
  const outcome = input.outcome ?? 'unverified';
  const techniques = recordedTechniqueScores(input.techniques);
  if (!['finished', 'stalled', 'timeout', 'incomplete', 'unverified', 'drill-clear'].includes(outcome)) {
    throw new TypeError('单局结束状态无效。');
  }
  return {
    ...keyRecording(configuration, input.edges, outcome, duration),
    ...(techniques ? { techniques } : {}),
    ...(protocol.definition ? { raceProtocol: protocol } : {}),
    ...(input.importInfo?.source === 'kartsim-train-reference' ?
      { importInfo: { source: 'kartsim-train-reference', timing: 'scheduled-go-v1' } } : {}),
    ...(input.importInfo?.source === 'unknown' ?
      { importInfo: { source: 'unknown', timing: 'fixed-ticks-v1' } } : {}),
    stage: ['training', 'evaluation', 'practice', 'baseline', 'reference', 'diagnostic'].includes(input.stage) ? input.stage : stage,
    ...(Number.isSafeInteger(input.steps) && input.steps >= 0 ? { steps: input.steps } : {}),
    ...(Number.isSafeInteger(input.crashes) && input.crashes >= 0 ? { crashes: input.crashes } : {}),
    ...(Number.isSafeInteger(input.completedLaps) && input.completedLaps >= 0 ? { completedLaps: input.completedLaps } : {}),
    ...(Number.isSafeInteger(input.section) && input.section >= 0 ? { section: input.section } : {}),
    ...(typeof input.scenario === 'string' && /^[a-z0-9-]{1,64}$/.test(input.scenario) ? { scenario: input.scenario } : {}),
    ...(input.diagnostic && /^(legacy|\d{12}-[a-f0-9]{8})$/.test(input.diagnostic.generation) &&
      /^[a-f0-9]{64}$/.test(input.diagnostic.modelSha256) ? { diagnostic: { generation: input.diagnostic.generation,
        modelSha256: input.diagnostic.modelSha256 } } : {}),
    ...(input.verified === true ? { verified: true } : {}),
    ...(Number.isSafeInteger(input.createdAt) && input.createdAt > 0 && input.createdAt <= 8_640_000_000_000_000
      ? { createdAt: input.createdAt } : {}),
  };
}

export function raceRecords(runs, uploads, ranking) {
  let importedResults;
  let revision = 0;
  let writing = Promise.resolve();
  let sweeping;
  const retentionFile = join(runs, '_record-retention.json');
  const outcomes = new Map();
  const finishCache = new Map();
  const diagnostics = new Map();
  const rankedCache = new Map();
  const mutate = action => {
    const result = writing.then(action);
    writing = result.catch(() => {});
    return result;
  };
  const marker = id => join(uploads, id + '.deleted');
  const finishAlias = id => {
    const match = /^(?:local~([a-z0-9_-]+)~eval-([0-9]{3})|legacy~([a-z0-9_-]+)~([0-9]{1,3}))$/i.exec(id);
    return match?.[1] ? 'legacy~' + match[1] + '~' + (Number(match[2]) - 1) : id;
  };
  const deleted = id => access(marker(finishAlias(id))).then(() => true, () => false);
  function pathFor(id) {
    const file = local.exec(id);
    if (file) return recordFile(join(runs, file[1]), file[2]);
    const received = imported.exec(id);
    if (received) return join(uploads, received[1] + '.json');
  }
  async function evaluationIds(run) {
    const evaluation = await read(publishedFile(join(runs, run), 'evaluation.json')).catch(ifMissing);
    return Array.isArray(evaluation?.candidate) ? evaluation.candidate.map(row =>
      typeof row?.raceRecord === 'string' && evaluationName.test(row.raceRecord) ? row.raceRecord : null) : [];
  }
  async function record(id) {
    const temporary = diagnostics.get(id);
    if (temporary && temporary.expires > Date.now()) return temporary.value;
    if (!(local.test(id) || legacy.test(id) || imported.test(id)) || await deleted(id)) return null;
    const file = pathFor(id);
    if (file) {
      const value = await read(file).catch(ifMissing);
      return value ? normalizeRaceRecord(value) : null;
    }
    const old = legacy.exec(id);
    if (old) {
      const current = (await evaluationIds(old[1]))[Number(old[2])];
      if (current) return record('local~' + old[1] + '~' + current);
      const items = await read(join(runs, old[1], 'keys.json')).catch(ifMissing);
      if (!Array.isArray(items) || !items[Number(old[2])]) return null;
      return normalizeRaceRecord(items[Number(old[2])], 'evaluation');
    }
    return null;
  }

  async function inventory(run, standalone, bundles) {
    const candidates = [];
    const archived = new Set((await entries(uploads)).map(item => item.name));
    for (const folder of await entries(runs)) {
      if (standalone || !folder.isDirectory() || !isRun.test(folder.name) || (run && folder.name !== run)) continue;
      const name = folder.name;
      const steps = committedBatchStep(join(runs, name));
      for (const directory of publishedRecords(join(runs, name))) {
        const files = (await lstat(directory).catch(ifMissing))?.isDirectory() ? await entries(directory) : [];
        for (const item of files) {
          if (!item.isFile() || !item.name.endsWith('.json')) continue;
          const id = 'local~' + name + '~' + item.name.slice(0, -5);
          if (local.test(id) && committedRecord(item.name, steps)) {
            candidates.push({ id, run: name, order: name + '~' + item.name, file: join(directory, item.name) });
          }
        }
      }
      const file = join(runs, name, 'keys.json');
      const original = await lstat(file).catch(ifMissing);
      if (!original?.isFile()) continue;
      const keys = await read(file).catch(ifMissing);
      if (!Array.isArray(keys) || !keys.length) continue;
      const ids = await evaluationIds(name);
      const obsolete = new Set();
      for (let i = 0; i < Math.min(1000, keys.length); i += 1) {
        if (!keys[i]) continue;
        const id = 'legacy~' + name + '~' + i;
        if (ids[i] || archived.has(id + '.deleted')) obsolete.add(i);
        else candidates.push({ id, run: name, order: name + '~' + String(i).padStart(3, '0'),
          value: keys[i], file, index: i });
      }
      bundles?.set(file, { keys, obsolete, original });
    }
    candidates.sort((a, b) => b.order.localeCompare(a.order));
    if (!run && (await lstat(uploads).catch(ifMissing))?.isDirectory()) {
      const received = (await entries(uploads)).filter(item => item.isFile() && /^[a-f0-9]{64}\.json$/.test(item.name));
      const items = [];
      for (const item of received) {
        const file = join(uploads, item.name);
        const info = await lstat(file).catch(ifMissing);
        if (info?.isFile()) items.push({ id: 'import~' + item.name.slice(0, -5), file, updated: info.mtimeMs });
      }
      items.sort((a, b) => b.updated - a.updated);
      return items.concat(candidates).filter(entry => !archived.has(finishAlias(entry.id) + '.deleted'));
    }
    return candidates.filter(entry => !archived.has(finishAlias(entry.id) + '.deleted'));
  }

  async function list(run, offset, standalone = false, applyRetention = true) {
    if (applyRetention) await sweep();
    const visible = await inventory(run, standalone);
    const size = 100;
    const rows = await Promise.all(visible.slice(offset, offset + size).map(async entry => {
      try {
        const value = entry.value ? normalizeRaceRecord(entry.value, 'evaluation') : await record(entry.id);
        if (!value) return null;
        const { configuration, durationMs, outcome, stage, steps, raceProtocol, importInfo } = value;
        return { id: entry.id, run: entry.run, configuration, durationMs, outcome, stage, steps, raceProtocol, importInfo };
      } catch (error) {
        return { id: entry.id, run: entry.run, error: error.message };
      }
    }));
    return { rows: rows.filter(Boolean), total: visible.length, next: offset + size < visible.length ? offset + size : null };
  }

  async function ranked(available, write = false) {
    const bundles = new Map();
    const all = await inventory(null, false, bundles);
    const groups = new Map();
    const owners = new Map();
    const present = new Set();
    for (const entry of all) {
      const stat = await lstat(entry.file).catch(ifMissing);
      if (!stat?.isFile()) continue;
      present.add(entry.id);
      const stamp = `${stat.mtimeMs}/${stat.size}`;
      let candidate = rankedCache.get(entry.id);
      if (candidate?.stamp !== stamp) {
        const value = await (entry.value ? Promise.resolve().then(() => normalizeRaceRecord(entry.value, 'evaluation')) :
          record(entry.id)).catch(error => {
          if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error;
          return null;
        });
        let row = null;
        if (value && isRankable(entry, value)) {
          const { configuration, durationMs, outcome, stage, steps, raceProtocol, importInfo, diagnostic } = value;
          const fingerprint = entry.run ? finishAlias(entry.id) : createHash('sha256').update(JSON.stringify(value.edges)).digest('hex');
          row = { id: entry.id, run: entry.run, scope: raceGroup(value), fingerprint, configuration,
            durationMs, outcome, stage, steps, raceProtocol, importInfo, diagnostic, timestamp: value.createdAt ?? stat.mtimeMs };
        }
        candidate = { stamp, row };
        rankedCache.set(entry.id, candidate);
      }
      if (!candidate.row) continue;
      if (entry.run && !owners.has(entry.run)) owners.set(entry.run, ranking.owner(entry.run));
      const modelId = owners.get(entry.run) ?? null;
      const group = JSON.stringify([modelId, candidate.row.scope]);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({ ...candidate.row, modelId });
    }
    for (const id of rankedCache.keys()) if (!present.has(id)) rankedCache.delete(id);
    const rows = [];
    for (const group of groups.values()) {
      group.sort((a, b) => a.durationMs - b.durationMs || a.timestamp - b.timestamp || a.id.localeCompare(b.id));
      const seen = new Set();
      for (const { fingerprint, ...row } of group) {
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        rows.push({ ...row, rank: seen.size });
        if (seen.size === topTen.maxRecords) break;
      }
    }
    if (write) {
      const kept = new Set(rows.map(row => row.id));
      const removed = all.filter(row => !kept.has(row.id));
      const old = new Set(removed.filter(row => row.run ? ranking.legacy(row.run) : available.has(row.file)).map(row => row.file));
      for (const [file, bundle] of bundles) if (bundle.obsolete.size) old.add(file);
      async function backup(file) {
        if (!ranking.backup) return;
        const destination = join(ranking.backup, relative(runs, file));
        await mkdir(dirname(destination), { recursive: true });
        try { await copyFile(file, destination, constants.COPYFILE_EXCL); }
        catch (error) { if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error; }
      }
      for (const file of old) await backup(file);
      if (old.size && ranking.backup) {
        const report = join(ranking.backup, 'migration.json');
        const previous = await read(report).catch(ifMissing);
        const backedUp = [...new Set([...(previous?.backedUp ?? []), ...[...old].map(file => relative(runs, file))])];
        await writeJson(report, { backedUp, checkedAt: new Date().toISOString() });
      }
      for (const { file, index } of removed) {
        if (index === undefined) await rm(file, { force: true });
        else bundles.get(file).obsolete.add(index);
      }
      for (const [file, { keys, obsolete, original }] of bundles) {
        if (!obsolete.size) continue;
        if (!old.has(file)) await backup(file);
        for (const index of obsolete) keys[index] = null;
        const length = keys.findLastIndex(Boolean) + 1;
        if (length) await writeJson(file, keys.slice(0, length), original);
        else await rm(file, { force: true });
      }
      if (removed.length) {
        importedResults = undefined;
        finishCache.clear();
        revision += 1;
      }
    }
    return rows.sort((a, b) => a.configuration.track.localeCompare(b.configuration.track) ||
      a.configuration.kart - b.configuration.kart || a.scope.localeCompare(b.scope) || a.rank - b.rank || a.id.localeCompare(b.id));
  }

  let oldImports;
  let roster;
  const rankedSweep = async () => {
    oldImports ??= new Set((await entries(uploads)).map(item => join(uploads, item.name)));
    for (const [id, value] of diagnostics) if (value.expires <= Date.now()) diagnostics.delete(id);
    const rows = await ranked(oldImports, true);
    const next = rows.map(row => row.id).join(' ');
    if (roster !== next) revision += 1;
    roster = next;
    return rows;
  };

  async function retention() {
    if (ranking) return topTen;
    const saved = await read(retentionFile).catch(ifMissing);
    return saved ? validRetention(saved) : defaultRetention;
  }

  async function prune({ maxRecords, finishedOnly }) {
    if (maxRecords === null && !finishedOnly) return 0;
    const bundles = new Map();
    const candidates = await inventory(null, false, bundles);
    const sorted = [];
    const inspected = new Map();
    for (const candidate of candidates) {
      let info = inspected.get(candidate.file);
      if (!info) {
        info = await lstat(candidate.file).catch(ifMissing);
        if (info?.isFile()) inspected.set(candidate.file, info);
      }
      if (info?.isFile()) sorted.push({ ...candidate, updated: info.mtimeMs });
    }
    sorted.sort((a, b) => b.updated - a.updated || b.id.localeCompare(a.id, 'en', { numeric: true }));
    const keptOutcomes = new Map();
    const expired = [];
    let retained = 0;
    let removed = 0;
    for (const { file, index, value, updated } of sorted) {
      let finished = true;
      if (finishedOnly && (maxRecords === null || retained < maxRecords)) {
        const cached = outcomes.get(file);
        finished = value ? value.outcome === 'finished' : cached?.updated === updated ? cached.finished :
          (await read(file).catch(error => {
            if (!(error instanceof SyntaxError)) ifMissing(error);
          }))?.outcome === 'finished';
        if (!value && finished) keptOutcomes.set(file, { updated, finished });
      }
      if (finished && (maxRecords === null || retained < maxRecords)) {
        retained += 1;
      } else {
        if (index === undefined) expired.push(file);
        else bundles.get(file).obsolete.add(index);
        removed += 1;
      }
    }
    outcomes.clear();
    for (const [file, value] of keptOutcomes) outcomes.set(file, value);
    try {
      for (const file of expired) await rm(file, { force: true });
      for (const [file, { keys, obsolete, original }] of bundles) {
        if (!obsolete.size) continue;
        for (const index of obsolete) keys[index] = null;
        const length = keys.findLastIndex(Boolean) + 1;
        if (length) await writeJson(file, keys.slice(0, length), original);
        else await rm(file, { force: true });
      }
    } finally {
      if (removed) {
        importedResults = undefined;
        finishCache.clear();
        revision += 1;
      }
    }
    return removed;
  }

  function sweep() {
    if (!sweeping) sweeping = mutate(async () => ranking ? rankedSweep() : prune(await retention()))
      .finally(() => { sweeping = undefined; });
    return sweeping;
  }

  function setRetention(input) {
    return mutate(async () => {
      if (ranking) throw Object.assign(new Error('游戏记录固定保留同赛制前十。'), { statusCode: 409 });
      const settings = validRetention(input);
      await mkdir(runs, { recursive: true });
      await writeJson(retentionFile, settings);
      try { return { ...settings, removed: await prune(settings) }; }
      catch (error) { return { ...settings, cleanupError: error.message }; }
    });
  }

  async function save(input) {
    const recordings = (Array.isArray(input) ? input : [input]).map(item => normalizeRaceRecord(item));
    if (!recordings.length || recordings.length > 100) throw new TypeError('每次导入 1 至 100 局。');
    const settings = await retention();
    if (ranking) oldImports ??= new Set((await entries(uploads)).map(item => join(uploads, item.name)));
    await mkdir(uploads, { recursive: true });
    const saved = [];
    for (const row of recordings) {
      if (settings.finishedOnly && row.outcome !== 'finished' || ranking && !isRankable({}, row)) continue;
      const bytes = JSON.stringify(row);
      const hash = createHash('sha256').update(bytes).digest('hex');
      const file = join(uploads, hash + '.json');
      if (!(await stat(file).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }))) {
        const temporary = join(uploads, randomUUID() + '.tmp');
        try {
          await writeFile(temporary, bytes, { flag: 'wx' });
          await rename(temporary, file);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      await rm(marker('import~' + hash), { force: true });
      saved.push('import~' + hash);
    }
    importedResults = undefined;
    if (saved.length) revision += 1;
    if (ranking) {
      const retained = new Set((await rankedSweep()).map(row => row.id));
      return [...new Set(saved)].filter(id => retained.has(id));
    }
    if (!await prune(settings)) return saved;
    const retained = await Promise.all(saved.map(id => access(pathFor(id)).then(() => id, ifMissing)));
    return retained.filter(Boolean);
  }

  async function importedFinishes() {
    if (!importedResults) importedResults = (await Promise.all((await entries(uploads)).map(async item => {
      if (!item.isFile() || !/^[a-f0-9]{64}\.json$/.test(item.name)) return null;
      const id = 'import~' + item.name.slice(0, -5);
      const result = await record(id).catch(() => null);
      return result?.outcome === 'finished'
        ? { id, configuration: result.configuration, timeMs: result.durationMs, scenario: result.scenario, stage: result.stage } : null;
    }))).filter(Boolean);
    return importedResults;
  }
  async function localFinishes() {
    const result = [];
    for (const folder of await entries(runs)) {
      if (!folder.isDirectory() || !isRun.test(folder.name)) continue;
      const directories = publishedRecords(join(runs, folder.name));
      const steps = committedBatchStep(join(runs, folder.name));
      const states = await Promise.all(directories.map(dir => stat(dir).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      })));
      const stamp = steps + '|' + directories.map((dir, index) => dir + ':' + states[index]?.mtimeMs).join('|');
      let indexed = finishCache.get(folder.name);
      if (indexed?.stamp !== stamp) {
        const done = new Map();
        for (const [index, dir] of directories.entries()) {
          if (!states[index]?.isDirectory()) continue;
          for (const file of await entries(dir)) {
            const id = 'local~' + folder.name + '~' + file.name.slice(0, -5);
            if (!file.isFile() || !file.name.endsWith('.json') || !local.test(id) || !committedRecord(file.name, steps)) continue;
            const saved = indexed?.done.has(id) ? indexed.done.get(id) :
              await read(join(dir, file.name)).then(value => value.outcome === 'finished' && value.configuration &&
                Number.isFinite(value.durationMs) ? { id, configuration: value.configuration, timeMs: value.durationMs, stage: value.stage,
                  scenario: value.scenario,
                  run: folder.name } : null).catch(() => null);
            done.set(id, saved);
          }
        }
        indexed = { stamp, done };
        finishCache.set(folder.name, indexed);
      }
      for (const row of indexed.done.values()) if (row) result.push(row);
    }
    return result;
  }
  async function remove(id) {
    if (!(local.test(id) || legacy.test(id) || imported.test(id))) throw new TypeError('单局编号无效。');
    if (await deleted(id)) return false;
    const old = legacy.exec(id);
    if (old && !await record(id)) return false;
    const current = old && (await evaluationIds(old[1]))[Number(old[2])];
    const canonical = current && local.test('local~' + old[1] + '~' + current) ? 'local~' + old[1] + '~' + current : id;
    const file = pathFor(canonical);
    if (file) {
      const parents = [dirname(file), ...(local.test(canonical) ? [dirname(dirname(file))] : [])];
      for (const path of parents) {
        const folder = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (!folder?.isDirectory()) return false;
      }
      if (!old && !await access(file).then(() => true, () => false)) return false;
    }
    await mkdir(uploads, { recursive: true });
    if (!(await lstat(uploads)).isDirectory()) throw new TypeError('单局索引目录无效。');
    const flag = marker(finishAlias(canonical));
    await writeFile(flag, '');
    try {
      if (file) await rm(file, { force: true });
    } catch (error) {
      await rm(flag, { force: true });
      throw error;
    }
    importedResults = undefined;
    revision += 1;
    return true;
  }

  function removeRun(run, deleteRun) {
    return removeRuns([run], deleteRun);
  }
  function removeRuns(runsToRemove, deleteRun) {
    return mutate(async () => {
      const deletedRuns = new Set(runsToRemove.filter(deleteRun).map(run => {
        finishCache.delete(run);
        return run.toLowerCase();
      }));
      if (!deletedRuns.size) return false;
      revision += 1;
      if ((await lstat(uploads).catch(ifMissing))?.isDirectory()) {
        for (const item of await entries(uploads)) {
          const [source, name] = item.name.toLowerCase().split('~');
          if (item.isFile() && item.name.endsWith('.deleted') && ['local', 'legacy'].includes(source) && deletedRuns.has(name)) {
            await rm(join(uploads, item.name), { force: true });
          }
        }
      }
      return true;
    });
  }
  async function removedIds() {
    const markers = new Set((await entries(uploads)).filter(item => item.name.endsWith('.deleted')).map(item => item.name.slice(0, -8)));
    return id => id && markers.has(finishAlias(id));
  }
  async function evaluationKeys(run) {
    const items = await read(join(runs, run, 'keys.json')).catch(ifMissing) ?? [];
    const ids = await evaluationIds(run);
    const omitted = await removedIds();
    const result = [];
    for (let index = 0; index < Math.max(ids.length, items.length); index += 1) {
      if (omitted('legacy~' + run + '~' + index)) continue;
      const value = ids[index] ? await record('local~' + run + '~' + ids[index]) : items[index];
      if (value) result.push(value);
    }
    return result;
  }

  async function replayable(id) {
    const file = pathFor(id);
    return file ? (await lstat(file).catch(ifMissing))?.isFile() : Boolean(await record(id).catch(() => null));
  }

  async function hasEvaluationKeys(run, candidates) {
    for (const [index, race] of candidates.entries()) {
      const id = typeof race?.raceRecord === 'string' && evaluationName.test(race.raceRecord)
        ? 'local~' + run + '~' + race.raceRecord : 'legacy~' + run + '~' + index;
      if (await replayable(id)) return true;
    }
    return candidates.length === 0 &&
      (await lstat(join(runs, run, 'keys.json')).catch(ifMissing))?.isFile() === true;
  }

  return { record, list, save: input => mutate(() => save(input)), importedFinishes, localFinishes,
    ranked: () => mutate(() => ranked()),
    diagnostic(id, value) {
      diagnostics.set(id, { value: normalizeRaceRecord(value), expires: Date.now() + 15 * 60_000 });
    },
    remove: id => mutate(() => remove(id)), removeRun, removeRuns, removedIds, evaluationKeys, hasEvaluationKeys, replayable, retention,
    setRetention, sweep, revision: () => revision, waitForWrites: () => writing };
}
