import { open, readFile, stat } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { RhoReader } from '../.runtime/KartSim-main/client/src/codecs/rho.ts';
import { Rho5Reader } from '../.runtime/KartSim-main/client/src/codecs/rho5.ts';

export const mirror = new URL('../.runtime/KartSim-main/mirror/', import.meta.url);
export const archiveFile = name => new URL('p3553/' + name, mirror);
let index;
export function readArchiveIndex() {
  return index ??= readFile(new URL('__p3553/archive-index', mirror))
    .then(data => JSON.parse(inflateSync(data)));
}

async function source(name) {
  const path = archiveFile(name);
  const { size } = await stat(path);
  return {
    name, size,
    arrayBuffer: async () => Uint8Array.from(await readFile(path)).buffer,
    slice(start, end) {
      return {
        async arrayBuffer() {
          const handle = await open(path);
          try {
            const buffer = new Uint8Array(end - start);
            let offset = 0;
            while (offset < buffer.length) {
              const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
              if (!bytesRead) throw new Error(name + ' 资源读取不完整。');
              offset += bytesRead;
            }
            return buffer.buffer;
          } finally {
            await handle.close();
          }
        },
      };
    },
  };
}

const splitSources = new Map();
export async function archiveReader(name) {
  const archives = await readArchiveIndex();
  const rho = archives.rho.find(entry => entry.name === name);
  if (rho) return new RhoReader(await source(name), rho);
  const rho5 = archives.rho5.find(entry => entry.name === name);
  if (!rho5) throw new Error('资源索引中找不到 ' + name);
  // Keep the reader local to this request so decoded track payloads are collectible.
  if (!splitSources.has(name)) {
    splitSources.set(name, Promise.all(rho5.parts.map(part => source(part.name))).catch(error => {
      splitSources.delete(name);
      throw error;
    }));
  }
  return new Rho5Reader(rho5, await splitSources.get(name));
}
