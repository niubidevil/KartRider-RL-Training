import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { keyRecording, validateRecording } from './recording-format.mjs';

const runName = '[a-z0-9][a-z0-9_-]{0,100}';
const local = new RegExp('^local~(' + runName + ')~((?:train|probe)-[0-9]{12}|(?:eval|baseline)-[0-9]{3})$', 'i');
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
  async function record(id) {
    if (id === 'reference') return normalizeRaceRecord(await read(reference), 'reference');
    const file = local.exec(id);
    if (file) return normalizeRaceRecord(await read(join(runs, file[1], 'records', file[2] + '.json')));
    const old = legacy.exec(id);
    if (old) {
      const items = await read(join(runs, old[1], 'keys.json'));
      if (!Array.isArray(items) || !Object.hasOwn(items, old[2])) return null;
      return normalizeRaceRecord(items[Number(old[2])], 'evaluation');
    }
    const found = imported.exec(id);
    return found ? normalizeRaceRecord(await read(join(uploads, found[1] + '.json'))) : null;
  }

  async function list(run, offset) {
    const candidates = [];
    for (const folder of await entries(runs)) {
      if (!folder.isDirectory() || !isRun.test(folder.name) || (run && folder.name !== run)) continue;
      const name = folder.name;
      const files = await entries(join(runs, name, 'records'));
      for (const item of files) {
        if (!item.isFile() || !item.name.endsWith('.json')) continue;
        const id = 'local~' + name + '~' + item.name.slice(0, -5);
        if (local.test(id)) candidates.push({ id, run: name, order: name + '~' + item.name });
      }
      if (!files.some(item => /^eval-\d{3}\.json$/.test(item.name))) {
        const keys = await read(join(runs, name, 'keys.json')).catch(error => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        for (let i = 0; Array.isArray(keys) && i < Math.min(1000, keys.length); i += 1) {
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
      if (await access(reference).then(() => true, () => false)) items.unshift({ id: 'reference' });
      candidates.unshift(...items);
    }
    const size = 100;
    const rows = await Promise.all(candidates.slice(offset, offset + size).map(async entry => {
      try {
        const { configuration, durationMs, outcome, stage, steps } = entry.value
          ? normalizeRaceRecord(entry.value, 'evaluation') : await record(entry.id);
        return { id: entry.id, run: entry.run, configuration, durationMs, outcome, stage, steps };
      } catch (error) {
        return { id: entry.id, run: entry.run, error: error.message };
      }
    }));
    return { rows, total: candidates.length, next: offset + size < candidates.length ? offset + size : null };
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
  return { record, list, save, importedFinishes };
}
