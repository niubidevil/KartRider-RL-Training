import { createInterface } from 'node:readline';
import { simulationFactory } from './simulation-session.mjs';

const open = await simulationFactory(process.argv[2], process.argv[3] === undefined ? undefined : Number(process.argv[3]),
  JSON.parse(process.argv[4] ?? '{}'));
const session = await open();
try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let result;
    try { result = await session.request(JSON.parse(line)); }
    catch (error) { result = { error: error.message }; }
    process.stdout.write(JSON.stringify(result) + '\n');
  }
} finally {
  session.dispose();
}
