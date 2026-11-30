import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { gameMirror, gameRevision, gameRoot } from './game-version.mjs';
import models from './vehicle-assets.json' with { type: 'json' };

const indexPath = new URL('__p3553/archive-index', gameMirror);
const manifestPath = new URL('__p3553/resources', gameMirror);
const p3553 = new URL('p3553/', gameMirror);
export const localResources = process.env.PPKDC_RESOURCE_REGISTRY ?? join(gameRoot, 'ppkdc-assets');
const statePath = join(localResources, 'registry.json');
const textureThemes = ['village', 'forest', 'desert', 'ice', 'tomb', 'mine', 'northeu', 'factory', 'pirate',
  'fairy', 'moonhill', 'gold', 'china', 'castle', 'nymph', 'mechanic', 'wkc', 'brodi', 'beach', 'jurassic',
  'world', 'nemo', 'sword', 'abyss', 'camelot', 'olympos', 'korea', 'mabi', 'maple', 'fengshen', 'common'];

let index;
let manifest;
let archiveNames;
let modelsByFolder;
export const hashValue = value => createHash('sha256').update(value).digest('hex');

export function assetIndex() {
  return index ??= JSON.parse(inflateSync(readFileSync(indexPath)));
}

export function assetsManifest() {
  return manifest ??= new Map(JSON.parse(readFileSync(manifestPath, 'utf8')).files.map(row => [row.name, row]));
}

export function archiveInfo(name) {
  if (!archiveNames) {
    const { rho, rho5 } = assetIndex();
    archiveNames = new Map([...rho, ...rho5].map(entry => [entry.name.toLowerCase(), entry]));
  }
  return archiveNames.get(name?.toLowerCase());
}

export function installedAsset(name) {
  return new URL(name, p3553);
}

export function assetPresent(name) {
  const info = assetsManifest().get(name);
  return Boolean(info && statSync(installedAsset(name), { throwIfNoEntry: false })?.size === info.size);
}

let current;
let stateStamp;
export function registry() {
  const signature = statSync(statePath, { throwIfNoEntry: false })?.mtimeMs;
  if (current && signature === stateStamp) return current;
  stateStamp = signature;
  const defaults = { blocked: { tracks: [], vehicles: [] }, tracks: {}, vehicles: {},
    pending: [], verified: { tracks: [], vehicles: [] } };
  current = signature === undefined ? defaults : { ...defaults, ...JSON.parse(readFileSync(statePath, 'utf8')) };
  return current;
}

export function needsResourceCheck(type, item, files) {
  const state = registry();
  return !state.verified[type].includes(item.id) && files.some(name => state.pending.includes(name));
}

export function writeRegistry(next) {
  mkdirSync(dirname(statePath), { recursive: true });
  const temporary = statePath + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(next), { flag: 'wx' });
  renameSync(temporary, statePath);
  current = next;
  stateStamp = statSync(statePath).mtimeMs;
}

export function resourceId(name) {
  return /^[a-z0-9][a-z0-9_-]{0,92}$/i.test(name);
}

export function modelFiles(folder) {
  if (!folder) return [];
  if (!modelsByFolder) {
    modelsByFolder = new Map();
    for (const archive of assetIndex().rho5) {
      for (const file of archive.files) {
        const match = /^kart_\/([^/]+)\//i.exec(file.path);
        if (!match) continue;
        const key = match[1].toLowerCase();
        const list = modelsByFolder.get(key) ?? [];
        list.push({ archive: archive.name, part: archive.parts.find(row => row.id === file.partId)?.name, path: file.path });
        modelsByFolder.set(key, list);
      }
    }
    for (const archive of assetIndex().rho) {
      if (!/^kart_/i.test(archive.name)) continue;
      const key = archive.name.slice(5, -4).toLowerCase();
      const list = modelsByFolder.get(key) ?? [];
      list.push(...archive.files.map(file => ({ archive: archive.name, part: archive.name, path: file.path })));
      modelsByFolder.set(key, list);
    }
  }
  return modelsByFolder.get(folder.toLowerCase()) ?? [];
}

export function trackFiles(track, visual = true) {
  if (track.custom) return [];
  const archive = archiveInfo(track.archive);
  if (!archive) return [];
  const path = track.path ?? '';
  const prefix = path.slice(0, path.lastIndexOf('/') + 1).toLowerCase();
  const ids = archive.parts && new Set(archive.files.filter(file => file.path.toLowerCase().startsWith(prefix))
    .map(file => file.partId));
  const files = archive.parts ? archive.parts.filter(part => ids.has(part.id)).map(part => part.name) : [archive.name];
  if (visual) {
    const folder = (track.folder ?? track.id).toLowerCase();
    const theme = textureThemes.find(theme => folder.startsWith(theme));
    const extras = ['theme_common.rho', theme && ('theme_' + theme + '.rho'), 'track_common.rho'];
    for (const extra of extras) if (extra && assetsManifest().has(extra)) files.push(extra);
  }
  return [...new Set(files)];
}

export function vehicleFolder(vehicle) {
  return vehicle.assetName ?? models[vehicle.id];
}

export function vehicleFiles(vehicle) {
  return vehicle.custom ? [] : [...new Set(modelFiles(vehicleFolder(vehicle)).map(file => file.part).filter(Boolean))];
}

function fileKeys(files) {
  const manifest = assetsManifest();
  return files.map(name => [name, manifest.get(name)?.sha256]).sort(([a], [b]) => a.localeCompare(b));
}

export function trackIdentity(track) {
  return track.contentHash ?? hashValue(JSON.stringify([gameRevision, track.path, track.laps, track.practice ?? null,
    fileKeys(trackFiles(track, false))]));
}

export function vehicleIdentity(vehicle) {
  return vehicle.contentHash ?? hashValue(JSON.stringify([gameRevision, vehicle.id, vehicleFolder(vehicle),
    fileKeys(vehicleFiles(vehicle))]));
}

export function resourceFile(type, id, name) {
  if (!resourceId(id) || !/^(?:model\.glb|track\.rho|thumb\.png)$/.test(name)) throw new TypeError('资源路径无效。');
  return join(localResources, type, id, name);
}

export function resourceExists(type, id, name) {
  return existsSync(resourceFile(type, id, name));
}

const customChecks = new Map();
export function customResourceMatches(type, item, name) {
  const path = resourceFile(type, String(item.id), name);
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile()) return false;
  if (!item.fileHash) return true;
  const signature = `${info.size}/${info.mtimeMs}/${info.ctimeMs}/${item.fileHash}`;
  let checked = customChecks.get(path);
  if (checked?.signature !== signature) {
    checked = { signature, valid: hashValue(readFileSync(path)) === item.fileHash };
    customChecks.set(path, checked);
  }
  return checked.valid;
}
