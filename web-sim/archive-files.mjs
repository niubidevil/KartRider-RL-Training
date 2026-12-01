import { open, readFile, stat } from 'node:fs/promises';
import { RhoReader } from '../.runtime/KartSim-main/client/src/codecs/rho.ts';
import { Rho5Reader } from '../.runtime/KartSim-main/client/src/codecs/rho5.ts';
import { scanRhoArchiveIndex } from '../.runtime/KartSim-main/client/src/codecs/rho-index-scan.ts';
import { gameMirror } from './game-version.mjs';
import { archiveInfo, assetIndex, assetsManifest, resourceFile } from './resource-state.mjs';
import { hashFile } from './original-resources.mjs';

export const mirror = gameMirror;
export const archiveFile = name => new URL('p3553/' + name, mirror);
export const readArchiveIndex = async () => assetIndex();
const verified = new Map();
let libraryPromise;

async function source(name, path = archiveFile(name)) {
  const { size, mtimeMs, ctimeMs } = await stat(path);
  const expected = assetsManifest().get(name);
  if (expected && path instanceof URL) {
    const signature = `${size}/${mtimeMs}/${ctimeMs}`;
    const key = path.href;
    if (verified.get(key)?.signature !== signature) {
      const matching = size === expected.size ? hashFile(path).then(hash => hash === expected.sha256) : Promise.resolve(false);
      verified.set(key, { signature, matching });
    }
    if (!(await verified.get(key).matching)) throw new RangeError(name + ' 与当前游戏版本的资源校验不符，请重新安装。');
  }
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

export function originalAssetSources() {
  return [...assetsManifest().values()].map(({ name, size }) => ({
    name, size,
    arrayBuffer: async () => (await source(name)).arrayBuffer(),
    slice: (start = 0, end = size) => ({
      arrayBuffer: async () => (await source(name)).slice(start, end).arrayBuffer(),
    }),
  }));
}

export function loadOriginalLibrary() {
  return libraryPromise ??= (async () => {
    const index = JSON.parse(JSON.stringify(assetIndex()),
      (_key, value) => value?.$u8 ? Uint8Array.from(Buffer.from(value.$u8, 'base64')) : value);
    // The generated module probes preload support when imported outside a browser.
    const installDocument = globalThis.document === undefined;
    if (installDocument) globalThis.document = { createElement: () => ({ relList: { supports: () => true } }) };
    let Sw;
    try {
      ({ Sw } = await import('../.runtime/KartSim-main/client/src/generated/library.js'));
    } finally {
      if (installDocument) delete globalThis.document;
    }
    return Sw.load(originalAssetSources(), undefined, index);
  })().catch(error => { libraryPromise = undefined; throw error; });
}

export async function archiveReader(name, wanted) {
  if (name.startsWith('custom~')) {
    const id = name.slice(7);
    const entry = await source('track_' + id + '.rho', resourceFile('tracks', id, 'track.rho'));
    const decoded = new RhoReader(entry, await scanRhoArchiveIndex(entry));
    return {
      files: decoded.files,
      read: path => path === 'ppkdc-thumb.png' ? readFile(resourceFile('tracks', id, 'thumb.png')) : decoded.read(path),
    };
  }
  const index = archiveInfo(name);
  if (!index) throw new Error('资源索引中找不到 ' + name);
  if (!index.parts) return new RhoReader(await source(index.name), index);
  const names = wanted && new Set(wanted.map(path => path.toLowerCase()));
  const files = names ? index.files.filter(file => names.has(file.path.toLowerCase())) : index.files;
  const ids = new Set(files.map(file => file.partId));
  const parts = index.parts.filter(part => ids.has(part.id));
  const sources = await Promise.all(parts.map(part => source(part.name)));
  return new Rho5Reader({ ...index, files, parts }, sources);
}
