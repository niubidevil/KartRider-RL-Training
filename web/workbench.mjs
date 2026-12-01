const integer = new Intl.NumberFormat('zh-CN');
const stepCount = value => integer.format(value ?? 0);
const finished = results => results.filter(row => row.outcome === 'finished' && Number.isFinite(row.timeMs));

export function automaticProgress(job) {
  if (job.trainingSeconds) {
    const target = job.trainingSeconds;
    const current = job.stopReason === 'time-budget' ? target : Math.min(target, job.trainingElapsedSeconds ?? 0);
    return { target, current, text: `已练 ${(current / 3600).toFixed(2)} / ${Number((target / 3600).toFixed(2))} 小时` };
  }
  const byRace = job.targetRaces > 0;
  const unit = byRace ? ' 局' : ' 步';
  const target = byRace ? job.targetRaces : job.steps;
  const current = job.segmentProgress ?? 0;
  const total = byRace ? job.completedRaces : job.progress;
  return { target, current, text: `已保存 ${stepCount(job.completedSegments)} 段 · 当前段 ${stepCount(current)} / ${stepCount(target)}${unit} · 累计 ${stepCount(total)}${unit}` };
}

export function canPauseTraining(job) {
  return !job?.remote && (job?.status === 'running' || (job?.automatic || job?.fastestOnly) && job.status === 'evaluating');
}

export function summarizeEpisodes(episodes) {
  const valid = finished(episodes);
  const lastTen = finished(episodes.slice(-10)).map(row => row.timeMs).sort((a, b) => a - b);
  const middle = Math.floor(lastTen.length / 2);
  const median = lastTen.length === 0 ? null : lastTen.length % 2 ? lastTen[middle] : (lastTen[middle - 1] + lastTen[middle]) / 2;
  return { completed: valid.length, best: valid.length ? Math.min(...valid.map(row => row.timeMs)) : null, median };
}

export const courseTitle = course => ({ formal: '正式发车对照', foundation: '基础完赛', refinement: '圈速精修', drill: '弯道专项' })[course?.phase ?? course];
