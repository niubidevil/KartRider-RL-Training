import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { Race } from '../web-sim/kartsim.mjs';
import { loadNodeRoad } from '../web-sim/load-node.mjs';

const [output, duration = '7200', interval = '30'] = process.argv.slice(2);
const seconds = Number(duration);
const intervalSeconds = Number(interval);
if (!output || !Number.isInteger(seconds) || seconds < 1 || !Number.isInteger(intervalSeconds) || intervalSeconds < 1) {
  throw new Error('Provide an output JSONL path and positive duration and sample interval in seconds.');
}

const race = new Race(await loadNodeRoad());
await mkdir(dirname(output), { recursive: true });
const started = performance.now();
let ticks = 0;
let races = 0;
let activeMs = 0;
let last = started;
do {
  const batchStarted = performance.now();
  for (let i = 0; i < 256; i += 1) {
    const result = race.followCourse(0, 150);
    ticks += 1;
    if (result.finished) {
      if (result.crashes) throw new Error('The reference controller collided during the endurance test.');
      races += 1;
      race.reset();
    }
  }
  const batchMs = performance.now() - batchStarted;
  activeMs += batchMs;
  // Yield the machine repeatedly during the background soak.
  await setTimeout(Math.max(8, batchMs * 2));
  const now = performance.now();
  const finished = now - started >= seconds * 1000;
  if (now - last >= intervalSeconds * 1000 || last === started || finished) {
    const row = JSON.stringify({
      wallTime: new Date().toISOString(), seconds: (now - started) / 1000,
      ticks, races, activeMs, memoryBytes: process.memoryUsage().rss, finished,
    });
    await appendFile(output, row + '\n');
    last = now;
    if (finished) break;
  }
} while (true);
