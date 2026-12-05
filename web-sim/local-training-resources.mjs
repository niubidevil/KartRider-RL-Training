import { availableParallelism, freemem, totalmem } from 'node:os';

const mib = 1024 * 1024;
const headroom = 1024 * mib;
export const trainingMemory = job => (1408 + 32 * (job.settings?.environments ?? 1)) * mib;

export function allocateTraining(job, occupying, limit, host = { cpus: availableParallelism(),
  free: freemem(), total: totalmem() }) {
  if (occupying.length >= limit) return { wait: '等待空闲训练槽' };
  if (occupying.some(item => !item.allocation)) return { wait: '等待旧版训练释放 CPU' };
  if (job.device === 'cuda' && occupying.some(item => item.device === 'cuda')) return { wait: '等待 CUDA 训练槽' };

  const budget = Math.max(1, host.cpus - 1);
  const occupied = new Set(occupying.flatMap(item => item.allocation.cpuSlots));
  const available = Array.from({ length: budget }, (_, slot) => slot).filter(slot => !occupied.has(slot));
  const desired = job.trainingThreads ?? Math.min(job.cores ?? 1, Math.max(1, Math.floor(budget / limit)));
  if (available.length < desired) return { wait: '等待可用 CPU' };

  const memory = trainingMemory(job);
  const reserved = occupying.reduce((sum, item) => sum + item.allocation.memory, 0);
  const starting = occupying.filter(item => item.status === 'starting')
    .reduce((sum, item) => sum + item.allocation.memory, 0);
  if (reserved + memory + headroom > host.total || starting + memory + headroom > host.free) {
    return { wait: '等待可用内存' };
  }
  return { allocation: { cpuSlots: available.slice(0, desired), memory } };
}
