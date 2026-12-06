import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { upstreamAssetBytes } from '../web-sim/original-resources.mjs';

async function installFile(directory, file, input) {
  const destination = join(directory, file.name);
  const temporary = destination + '.' + randomUUID() + '.part';
  const hash = createHash('sha256');
  let received = 0;
  try {
    await pipeline(input, new Transform({
      transform(chunk, _, callback) {
        received += chunk.length;
        if (received > file.size) return callback(new Error('Size exceeds the pinned manifest.'));
        hash.update(chunk);
        callback(null, chunk);
      },
    }), createWriteStream(temporary, { flags: 'wx' }));
    if (received !== file.size || hash.digest('hex') !== file.sha256) throw new Error('Size or SHA-256 mismatch.');
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function downloadAssetFiles(directory, files, onVerified = () => {}) {
  const failures = [];
  let cursor = 0;
  let downloaded = 0;
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
    while (cursor < files.length) {
      const file = files[cursor++];
      try {
        const input = Readable.from(upstreamAssetBytes(file, file.source), { objectMode: false });
        await installFile(directory, file, input);
        onVerified(++downloaded);
      } catch (error) {
        failures.push({ name: file.name, message: error.message });
      }
    }
  }));
  return { downloaded, failures };
}
