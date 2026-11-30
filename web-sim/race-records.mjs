import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { keyRecording, validateRecording } from './recording-format.mjs';

const runName = '[a-z0-9][a-z0-9_-]{0,100}';
const evaluationName = /^eval-(?:\d{12}-)?\d{3}(?:-[a-f0-9]{8})?$/;
const local = new RegExp('^local~(' + runName + ')~((?:(?:train|probe)-[0-9]{12}|(?:eval|baseline)-(?:[0-9]{12}-)?[0-9]{3})(?:-[a-f0-9]{8})?)$', 'i');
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

export function normalizeRaceRecord(input, stage = 'import') {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      (input.format !== undefined && input.format !== 'ppkdc-key-edges-v1')) throw new TypeError('不支持的单局记录格式。');
  const duration = validateRecording(input);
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
  };
  const outcome = input.outcome ?? 'unverified';
  if (!['finished', 'stalled', 'timeout', 'incomplete', 'unverified'].includes(outcome)) {
    throw new TypeError('单局结束状态无效。');
  }
  return {
    ...keyRecording(configuration, input.edges, outcome, duration),
    stage: ['training', 'evaluation', 'practice', 'baseline'].includes(input.stage) ? input.stage : stage,
    ...(Number.isSafeInteger(input.steps) && input.steps >= 0 ? { steps: input.steps } : {}),
    ...(Number.isSafeInteger(input.crashes) && input.crashes >= 0 ? { crashes: input.crashes } : {}),
    ...(Number.isSafeInteger(input.completedLaps) && input.completedLaps >= 0 ? { completedLaps: input.completedLaps } : {}),
    ...(Number.isSafeInteger(input.section) && input.section >= 0 ? { section: input.section } : {}),
  };
}

export function raceRecords(runs, uploads, reference) {
  let importedResults;
  const finishCache = new Map();
  const marker = id => join(uploads, id + '.deleted');
  const finishAlias = id => {
    const match = /^(?:local~([a-z0-9_-]+)~eval-([0-9]{3})|legacy~([a-z0-9_-]+)~([0-9]{1,3}))$/i.exec(id);
    return match?.[1] ? 'legacy~' + match[1] + '~' + (Number(match[2]) - 1) : id;
  };
  const deleted = id => access(marker(finishAlias(id))).then(() => true, () => false);
  function pathFor(id) {
    const file = local.exec(id);
    if (file) return join(runs, file[1], 'records', file[2] + '.json');
    const received = imported.exec(id);
    if (received) return join(uploads, received[1] + '.json');
  }
  async function evaluationIds(run) {
    const evaluation = await read(join(runs, run, 'evaluation.json')).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return Array.isArray(evaluation?.candidate) ? evaluation.candidate.map(row =>
      typeof row?.raceRecord === 'string' && evaluationName.test(row.raceRecord) ? row.raceRecord : null) : [];
  }
  async function record(id) {
    if (id === 'reference') return normalizeRaceRecord(await read(reference), 'reference');
    if (!(local.test(id) || legacy.test(id) || imported.test(id)) || await deleted(id)) return null;
    const file = local.exec(id);
    if (file) return normalizeRaceRecord(await read(join(runs, file[1], 'records', file[2] + '.json')));
    const old = legacy.exec(id);
    if (old) {
      const current = (await evaluationIds(old[1]))[Number(old[2])];
      if (current && await deleted('local~' + old[1] + '~' + current)) return null;
      const items = await read(join(runs, old[1], 'keys.json'));
      if (!Array.isArray(items) || !Object.hasOwn(items, old[2])) return null;
      return normalizeRaceRecord(items[Number(old[2])], 'evaluation');
    }
    const found = imported.exec(id);
    return found ? normalizeRaceRecord(await read(join(uploads, found[1] + '.json'))) : null;
  }

  async function list(run, offset, standalone = false) {
    const candidates = [];
    const archived = new Set((await entries(uploads)).map(item => item.name));
    for (const folder of await entries(runs)) {
      if (standalone || !folder.isDirectory() || !isRun.test(folder.name) || (run && folder.name !== run)) continue;
      const name = folder.name;
      const files = await entries(join(runs, name, 'records'));
      for (const item of files) {
        if (!item.isFile() || !item.name.endsWith('.json')) continue;
        const id = 'local~' + name + '~' + item.name.slice(0, -5);
        if (local.test(id)) candidates.push({ id, run: name, order: name + '~' + item.name });
      }
      if (!files.some(item => item.isFile() && item.name.endsWith('.json') && evaluationName.test(item.name.slice(0, -5)))) {
        const keys = await read(join(runs, name, 'keys.json')).catch(error => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        const ids = keys.length ? await evaluationIds(name) : [];
        for (let i = 0; Array.isArray(keys) && i < Math.min(1000, keys.length); i += 1) {
          if (ids[i] && archived.has(finishAlias('local~' + name + '~' + ids[i]) + '.deleted')) continue;
          candidates.push({ id: 'legacy~' + name + '~' + i, run: name, order: name + '~' + i, value: keys[i] });
        }
      }
    }
    candidates.sort((a, b) => b.order.localeCompare(a.order));
    if (!run) {
      const received = (await entries(uploads)).filter(item => item.isFile() && /^[a-f0-9]{64}\.json$/.test(item.name));
      const items = await Promise.all(received.map(async item => ({
        id: 'import~' + item.name.slice(0, -5), updated: (await stat(join(uploads, item.name))).mtimeMs,
      })));
      items.sort((a, b) => b.updated - a.updated);
      candidates.unshift(...items);
    }
    const visible = candidates.filter(entry => !archived.has(finishAlias(entry.id) + '.deleted'));
    const size = 100;
    const rows = await Promise.all(visible.slice(offset, offset + size).map(async entry => {
      try {
        const { configuration, durationMs, outcome, stage, steps } = entry.value
          ? normalizeRaceRecord(entry.value, 'evaluation') : await record(entry.id);
        return { id: entry.id, run: entry.run, configuration, durationMs, outcome, stage, steps };
      } catch (error) {
        return { id: entry.id, run: entry.run, error: error.message };
      }
    }));
    return { rows, total: visible.length, next: offset + size < visible.length ? offset + size : null };
  }

  async function save(input) {
    const recordings = (Array.isArray(input) ? input : [input]).map(item => normalizeRaceRecord(item));
    if (!recordings.length || recordings.length > 100) throw new TypeError('每次导入 1 至 100 局。');
    await mkdir(uploads, { recursive: true });
    const saved = [];
    for (const row of recordings) {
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
    return saved;
  }

  async function importedFinishes() {
    if (!importedResults) importedResults = (await Promise.all((await entries(uploads)).map(async item => {
      if (!item.isFile() || !/^[a-f0-9]{64}\.json$/.test(item.name)) return null;
      const id = 'import~' + item.name.slice(0, -5);
      const result = await record(id).catch(() => null);
      return result?.outcome === 'finished' ? { id, configuration: result.configuration, timeMs: result.durationMs } : null;
    }))).filter(Boolean);
    return importedResults;
  }
  async function localFinishes() {
    const result = [];
    for (const folder of await entries(runs)) {
      if (!folder.isDirectory() || !isRun.test(folder.name)) continue;
      const dir = join(runs, folder.name, 'records');
      const current = await stat(dir).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!current?.isDirectory()) continue;
      let indexed = finishCache.get(folder.name);
      if (indexed?.stamp !== current.mtimeMs) {
        const done = new Map();
        for (const file of await entries(dir)) {
          const id = 'local~' + folder.name + '~' + file.name.slice(0, -5);
          if (!file.isFile() || !file.name.endsWith('.json') || !local.test(id)) continue;
          const saved = indexed?.done.has(id) ? indexed.done.get(id) :
            await read(join(dir, file.name)).then(value => value.outcome === 'finished' && value.configuration &&
              Number.isFinite(value.durationMs) ? { id, configuration: value.configuration, timeMs: value.durationMs, stage: value.stage,
                run: folder.name } : null).catch(() => null);
          done.set(id, saved);
        }
        indexed = { stamp: current.mtimeMs, done };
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
    return true;
  }
  async function removedIds() {
    const markers = new Set((await entries(uploads)).filter(item => item.name.endsWith('.deleted')).map(item => item.name.slice(0, -8)));
    return id => id && markers.has(finishAlias(id));
  }
  async function evaluationKeys(run) {
    const items = await read(join(runs, run, 'keys.json'));
    const ids = await evaluationIds(run);
    const omitted = await removedIds();
    return items.filter((_, index) => !omitted('legacy~' + run + '~' + index) &&
      (!ids[index] || !omitted('local~' + run + '~' + ids[index])));
  }
  return { record, list, save, importedFinishes, localFinishes, remove, removedIds, evaluationKeys };
}
