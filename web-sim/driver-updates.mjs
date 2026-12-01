import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { publishedFile, publishedState } from './publication.mjs';
import { bestOfficial } from './task-monitor.mjs';

export function driverUpdates(runs, rebuild) {
  let running = false;
  let total = 0;
  let completed = 0;
  let errors = [];
  const reserved = new Set();

  function missing(models) {
    const tasks = [];
    for (const { name, status } of models) {
      const run = join(runs, name);
      const index = publishedState(run);
      // A legacy run writes in place. A published generation is already sealed.
      if (!index && ['queued', 'running', 'pausing', 'evaluating'].includes(status)) continue;
      const best = index && bestOfficial(run, index)?.generation;
      for (const generation of new Set([index?.latest ?? 'legacy', best].filter(Boolean))) {
        const directory = dirname(publishedFile(run, 'policy.json', index, generation));
        const has = file => existsSync(join(directory, file));
        if (has('policy.json') && has('policy.onnx')) continue;
        if (has('checkpoint.zip') || has('policy.zip') && (has('evaluation.json') || has('policy.json'))) {
          tasks.push({ name, generation, directory });
        }
      }
    }
    return tasks;
  }

  async function update(tasks) {
    try {
      for (const task of tasks) {
        try { await rebuild(task.directory); }
        catch (error) { errors.push(task.name + ' / ' + task.generation + ' · ' + error.message); }
        completed++;
      }
    } finally {
      running = false;
      reserved.clear();
    }
  }

  const snapshot = pending => ({ pending, running, completed, total, errors: [...errors] });
  return {
    get running() { return running; },
    uses: name => reserved.has(name.toLowerCase()),
    status: models => snapshot(missing(models).length),
    start(models) {
      const tasks = missing(models);
      if (!running) {
        total = tasks.length;
        completed = 0;
        errors = [];
        if (total) {
          running = true;
          for (const { name } of tasks) reserved.add(name.toLowerCase());
          void update(tasks);
        }
      }
      return snapshot(tasks.length);
    },
  };
}
