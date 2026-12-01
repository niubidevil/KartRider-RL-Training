import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const valid = value => typeof value === 'string' && /^\d{12}-[a-f0-9]{8}$/.test(value);

export function publishedState(directory) {
  let state;
  try {
    state = JSON.parse(readFileSync(join(directory, 'publication.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (state?.version !== 1 || !valid(state.latest) || !Array.isArray(state.generations) ||
      !state.generations.every(valid) || !state.generations.includes(state.latest)) {
    throw new TypeError('训练封存索引无效。');
  }
  return state;
}

export function publishedFile(directory, name, state = publishedState(directory), generation = state?.latest ?? 'legacy') {
  if (generation === 'legacy' || name === 'keys.json') return join(directory, name);
  if (!valid(generation) || !state?.generations.includes(generation)) {
    throw Object.assign(new RangeError('找不到指定的完整封存。'), { statusCode: 404 });
  }
  return join(directory, 'generations', generation, name);
}

export function publishedRecords(directory) {
  const state = publishedState(directory);
  return [join(directory, 'records'), ...(state?.generations ?? []).map(id => join(directory, 'generations', id, 'records'))];
}

export function committedBatchStep(directory) {
  try {
    const { steps } = JSON.parse(readFileSync(join(directory, 'batch-committed.json'), 'utf8'));
    if (!Number.isSafeInteger(steps) || steps < 0) throw new TypeError('批量样本游标无效。');
    return steps;
  } catch (error) {
    if (error.code === 'ENOENT') return Infinity;
    throw error;
  }
}

export function committedRecord(name, steps) {
  const match = /^train-(\d{12})(?:-[a-f0-9]{8})?/.exec(name);
  return !match || Number(match[1]) <= steps;
}

export function recordFile(directory, name) {
  if (!committedRecord(name, committedBatchStep(directory))) return undefined;
  const match = /^(?:eval|baseline)-(\d{12})-\d{3}-([a-f0-9]{8})$/.exec(name);
  if (match) {
    const generation = match[1] + '-' + match[2];
    const state = publishedState(directory);
    if (state?.generations.includes(generation)) return join(directory, 'generations', generation, 'records', name + '.json');
  }
  return join(directory, 'records', name + '.json');
}

export function hasPublishedPolicy(directory) {
  return existsSync(publishedFile(directory, 'policy.zip'));
}
