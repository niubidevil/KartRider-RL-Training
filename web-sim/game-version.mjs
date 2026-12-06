import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { pinnedGameRevision as builtin } from './recording-format.mjs';
import downloads from '../tools/downloads.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const data = join(root, '.runtime');
const versions = join(data, 'game-versions');
const preference = process.env.PPKDC_GAME_VERSION_FILE ?? join(data, 'game-version.json');
const builtinRoot = join(data, 'KartSim-main');
const revisionPattern = /^[a-f0-9]{40}$/;
const segment = '/.runtime/KartSim-main/client/';
export const defaultGameRevision = downloads.kartsim.defaultCommit;

export function validRevision(value) {
  return typeof value === 'string' && revisionPattern.test(value);
}

export function directoryOf(revision) {
  if (!validRevision(revision)) throw new TypeError('请输入 KartSim 的完整 40 位提交号。');
  return revision === builtin ? builtinRoot : join(versions, revision);
}

export function requestedRevision() {
  try {
    const saved = JSON.parse(readFileSync(preference, 'utf8'))?.revision;
    return validRevision(saved) ? saved : defaultGameRevision;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return defaultGameRevision;
    throw error;
  }
}

function installed(revision) {
  const dir = directoryOf(revision);
  return ['client/index.html', 'client/src/generated/vehicle.js', 'client/node_modules/vite/dist/node/index.js',
    'client/node_modules/tsx/dist/loader.mjs', 'client/node_modules/tsx/dist/esm/api/index.mjs',
    'mirror/__p3553/archive-index', 'mirror/__p3553/resources']
    .every(part => existsSync(join(dir, part)));
}

function compatible(revision) {
  const dir = directoryOf(revision);
  if (revision === builtin) return true;
  const mark = join(dir, '.ppkdc-compatible');
  if (!existsSync(mark) || !existsSync(join(dir, 'ppkdc-course-metadata.json'))) return false;
  return revision !== defaultGameRevision || readFileSync(mark, 'ascii') === downloads.kartsim.defaultSha256;
}

export function isGameVersionReady(revision = process.env.PPKDC_GAME_REVISION ?? requestedRevision()) {
  return validRevision(revision) && installed(revision) && compatible(revision);
}

const requested = requestedRevision();
export const gameRevision = process.env.PPKDC_GAME_REVISION ?? (
  isGameVersionReady(requested) ? requested : builtin
);
export const gameRoot = process.env.PPKDC_GAME_PROBE_ROOT ?? directoryOf(gameRevision);
export const gameMirror = pathToFileURL(join(gameRoot, 'mirror') + '/');

export function requestedGameVersion(revision) {
  if (!installed(revision) || !compatible(revision)) {
    throw new RangeError('这个游戏端尚未安装或通过兼容检查。');
  }
  mkdirSync(data, { recursive: true });
  const temp = preference + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify({ revision }), { flag: 'wx' });
  renameSync(temp, preference);
}

export function listGameVersions() {
  const names = existsSync(versions) ? readdirSync(versions) : [];
  return [...new Set([defaultGameRevision, builtin, ...names.filter(validRevision)])].map(revision => {
    const ready = installed(revision);
    let version;
    const entry = join(directoryOf(revision), 'client/src/generated/app.js');
    if (ready && existsSync(entry)) {
      const file = openSync(entry, 'r');
      try {
        const header = Buffer.alloc(180);
        readSync(file, header);
        version = /KartSim v(\d+(?:\.\d+)+)/.exec(header.toString())?.[1];
      } finally { closeSync(file); }
    }
    return { revision, version, installed: ready, compatible: compatible(revision) };
  });
}

export function resolveGameImport(specifier) {
  if (gameRevision === builtin) return undefined;
  const offset = specifier.indexOf(segment);
  if (offset === -1) return undefined;
  const relative = specifier.slice(offset + segment.length);
  if (!relative.startsWith('src/') || relative.split('/').includes('..')) return undefined;
  return join(gameRoot, 'client', relative);
}

let registered;
export function registerGameImports() {
  if (registered || gameRevision === builtin) return;
  registered = registerHooks({
    resolve(specifier, context, nextResolve) {
      const path = resolveGameImport(specifier);
      return nextResolve(path ? pathToFileURL(path).href : specifier, context);
    },
  });
}
