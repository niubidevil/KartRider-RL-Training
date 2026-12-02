import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { releasePackBytes, upstreamAssetBytes } from '../web-sim/original-resources.mjs';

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

// A fresh setup downloads each pack once. A repair downloads just the affected byte ranges.
export async function downloadAssetFiles(directory, files, onVerified = () => {}) {
  const groups = Map.groupBy(files, file => file.source.url);
  const queue = [];
  for (const group of groups.values()) {
    const { offset, total } = group[0].source;
    if (offset !== undefined && files.length > 1 && group.reduce((sum, file) => sum + file.size, 0) >= total / 2) {
      queue.push({ group, wholePack: true });
    } else {
      for (const file of group) queue.push({ group: [file], wholePack: false });
    }
  }
  const failures = [];
  let cursor = 0;
  let downloaded = 0;
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (cursor < queue.length) {
      const { group, wholePack } = queue[cursor++];
      const packPath = wholePack ? join(directory, randomUUID() + '.zip.part') : null;
      try {
        if (packPath) {
          await pipeline(Readable.from(releasePackBytes(group[0].source), { objectMode: false }),
            createWriteStream(packPath, { flags: 'wx' }));
        }
        for (const file of group) {
          try {
            const input = packPath && file.size ? createReadStream(packPath, {
              start: file.source.offset, end: file.source.offset + file.size - 1,
            }) : Readable.from(upstreamAssetBytes(file, file.source), { objectMode: false });
            await installFile(directory, file, input);
            onVerified(++downloaded);
          } catch (error) {
            failures.push({ name: file.name, message: error.message });
          }
        }
      } catch (error) {
        for (const file of group) failures.push({ name: file.name, message: error.message });
      } finally {
        if (packPath) await rm(packPath, { force: true });
      }
    }
  }));
  return { downloaded, failures };
}
