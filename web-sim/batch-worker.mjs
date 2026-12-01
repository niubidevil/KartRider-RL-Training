import { once } from 'node:events';
import { batchFrames, batchResponse, decodeBatch } from './batch-wire.mjs';
import { simulationFactory } from './simulation-session.mjs';

const count = Number(process.argv[5]);
if (!Number.isInteger(count) || count < 1 || count > 16) throw new RangeError('批量环境数须为 1 至 16。');
const open = await simulationFactory(process.argv[2], Number(process.argv[3]), JSON.parse(process.argv[4]));
const environments = [];
try {
  for (let index = 0; index < count; ++index) environments.push(await open());
  for await (const { requestId, payload } of batchFrames(process.stdin)) {
    let bytes;
    try {
      const requests = decodeBatch(payload, count);
      const rows = [];
      for (const { id, request } of requests) rows.push({ id, result: await environments[id].request(request) });
      bytes = batchResponse(requestId, rows);
    } catch (error) {
      bytes = batchResponse(requestId, [], error.message);
    }
    if (!process.stdout.write(bytes)) await once(process.stdout, 'drain');
  }
} finally {
  for (const environment of environments) environment.dispose();
}
