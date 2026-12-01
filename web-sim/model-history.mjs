import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { publishedFile, publishedState } from './publication.mjs';
import { officialRaces, summarizeRaces } from './task-monitor.mjs';

export async function modelHistory(runs, model, games) {
  const history = [];
  for (const job of model.members) {
    const directory = join(runs, job.name);
    const publication = publishedState(directory);
    const official = officialRaces(directory, publication);
    const reports = (await Promise.all((publication?.generations ?? ['legacy']).map(async generation => {
      try {
        const report = JSON.parse(await readFile(publishedFile(directory, 'evaluation.json', publication, generation), 'utf8'));
        const standard = report.standard?.candidate;
        const results = standard ? [standard] : report.candidate ?? [];
        return { generation, steps: report.steps, time: report.publishedAt, results,
          config: report.config, completedRaces: report.config?.completedRaces };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
      }
    }))).filter(Boolean);
    const [first, ...later] = job.launches?.length && job.launches[0].id === job.name
      ? job.launches : [{ id: job.name, fromStep: 0, fromRace: 0 }, ...(job.launches ?? [])];
    const segments = [first, ...later];
    const records = games.filter(game => game.run === job.name);
    for (const [index, segment] of segments.entries()) {
      const next = segments[index + 1];
      const owns = steps => (index === 0 || Number.isFinite(steps) && steps > segment.fromStep) &&
        (!next || !Number.isFinite(steps) || steps <= next.fromStep);
      const checkpoints = reports.filter(report => owns(report.steps));
      const matches = records.filter(record => owns(record.steps));
      const results = checkpoints.flatMap(report => report.results);
      const finished = results.filter(race => race.outcome === 'finished' && Number.isFinite(race.timeMs));
      const finishTimes = [...finished.map(race => race.timeMs), ...matches.map(record => record.durationMs)];
      const last = checkpoints.at(-1);
      history.push({
        id: segment.id, run: job.name, track: job.track ?? last?.config?.track, kart: job.kart ?? last?.config?.kart,
        monitor: { ...summarizeRaces(official.filter(race => owns(race.steps))) },
        modelId: model.id, start: segment.time ?? job.changes?.[0]?.time ?? (last?.time ? new Date(last.time).toISOString() : null),
        status: next ? 'ended' : job.status ?? (last ? 'complete' : 'imported'), seed: job.seed ?? last?.config?.seed,
        settings: segment.settings ?? last?.config?.settings ?? (later.length ? null : job.settings),
        learningRate: segment.learningRate ?? last?.config?.learningRate ?? (later.length ? null : job.learningRate),
        source: index > 0 ? { run: job.name, steps: segment.fromStep } : job.derivedFrom ??
          (job.resume ? { run: job.resume, generation: job.resumeGeneration } : null),
        imported: job.imported === true, completeCount: finished.length, evaluationCount: results.length,
        hasPolicy: job.hasPolicy === true, canAnalyze: index === segments.length - 1 && Boolean(job.status),
        canResume: index === segments.length - 1 && job.versionReady !== false &&
          (job.hasPolicy === true || job.imported && job.recoverable) &&
          ['paused', 'failed', 'complete'].includes(job.status) && job.policyMode !== 'speed',
        best: finishTimes.length ? Math.min(...finishTimes) : null, last: results.at(-1) ? {
          outcome: results.at(-1).outcome, timeMs: results.at(-1).timeMs,
        } : null,
        steps: Math.max(0, (next?.fromStep ?? job.sealedSteps ?? last?.steps ?? 0) -
          (index === 0 ? last?.config?.startSteps ?? 0 : segment.fromStep)),
        races: Math.max(0, (next?.fromRace ?? job.sealedRaces ?? last?.completedRaces ?? 0) - segment.fromRace),
        trainingSeconds: segment.trainingSeconds ?? job.trainingSeconds,
        checkpoints: checkpoints.map(({ generation, steps }) => ({ generation, steps })),
        records: matches,
      });
    }
  }
  return history.sort((a, b) => String(b.start ?? b.run).localeCompare(String(a.start ?? a.run)));
}
