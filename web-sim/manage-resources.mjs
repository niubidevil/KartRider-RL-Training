import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decodeMapPackage } from '../.runtime/KartSim-main/client/src/mapeditor/map-package.ts';
import { RhoReader } from '../.runtime/KartSim-main/client/src/codecs/rho.ts';
import { scanRhoArchiveIndex } from '../.runtime/KartSim-main/client/src/codecs/rho-index-scan.ts';
import { unzipSync } from '../.runtime/KartSim-main/client/node_modules/fflate/esm/index.mjs';
import { bundledVehicleSpecCatalog } from '../.runtime/KartSim-main/client/src/physics/bundled.ts';
import { attribute, decodeBinaryXml } from '../.runtime/KartSim-main/client/src/codecs/binary-xml.ts';
import { EXTRA_TRACK_CATEGORIES } from '../.runtime/KartSim-main/client/src/resources/extra-tracks.ts';
import { THEME_TITLES } from '../.runtime/KartSim-main/client/src/resources/resource-groups.ts';
import { allTracks, allVehicles, defaultSelection, trackById, vehicleById, trackAvailability, vehicleAvailability } from './race-catalog.mjs';
import { createRace, decodeSelectedTrack } from './kartsim.mjs';
import { loadNodeRoad } from './load-node.mjs';
import { archiveReader, loadOriginalLibrary } from './archive-files.mjs';
import { gameRevision } from './game-version.mjs';
import { upstreamAssetBytes } from './original-resources.mjs';
import { assetPresent, assetsManifest, hashValue, installedAsset, needsResourceCheck, registry, resourceFile, resourceId,
  trackFiles, vehicleFiles, vehicleIdentity, writeRegistry } from './resource-state.mjs';

const groups = {
  tracks: { list: allTracks, get: trackById, dependencies: trackFiles, availability: trackAvailability },
  vehicles: { list: allVehicles, get: value => vehicleById(Number(value)), dependencies: vehicleFiles,
    availability: vehicleAvailability },
};
const assetRepository = process.env.PPKDC_ASSET_GITHUB ?? 'kbl13350/KartSim';
const assetRef = process.env.PPKDC_ASSET_GITHUB_REF ?? gameRevision;
let trackPicker;

function group(type) {
  if (!Object.hasOwn(groups, type)) throw new TypeError('未知的资源类型。');
  return groups[type];
}

async function loadTrackPicker() {
  const library = await loadOriginalLibrary();
  const metadata = await library.trackMetadataCatalog();
  if (!metadata.length) {
    library.trackMetadataPromise = undefined;
    throw new RangeError('无法读取原版选图目录，请先在环境页准备游戏端基础资源。');
  }
  const tracks = await library.timeAttackTrackCatalog();
  const config = library.canonicalCandidates('dialog2_/selectTrackEx/config@cn.bml')
    .find(file => file.sourceName.toLowerCase() === 'dialog2_selecttrackex.rho');
  const themeOrder = config && assetPresent(config.sourceName)
    ? decodeBinaryXml(await config.bytes()).children.find(node => node.name === 'themeTabOrder')?.children
      .map(node => attribute(node, 'id')) ?? [] : [];
  const themes = [...new Set([...themeOrder, ...tracks.map(track => track.theme)])];
  return { tracks, themes };
}

async function pickerTracks() {
  trackPicker ??= loadTrackPicker().catch(error => { trackPicker = undefined; throw error; });
  const { tracks, themes } = await trackPicker;
  const catalog = new Map(allTracks().map(track => [track.id.toLowerCase(), track]));
  const original = tracks.map(choice => {
    const { id, title, theme, gameType, difficulty, resourceCategory } = choice;
    const item = catalog.get(id.toLowerCase());
    return { item, fields: { id: item?.id ?? id, title, theme, themeTitle: THEME_TITLES[theme] ?? theme,
      themeOrder: themes.indexOf(theme), gameType, difficulty, resourceCategory,
      resourceCategoryTitle: EXTRA_TRACK_CATEGORIES[resourceCategory] } };
  });
  return [...original, ...Object.values(registry().tracks).map(item => ({ item, fields: {
    theme: 'custom', themeTitle: '自定义地图', themeOrder: themes.length, gameType: item.mode,
  } }))];
}

async function pickerVehicles() {
  const library = await loadOriginalLibrary();
  const definitions = await library.itemTableGarageDefinitions().catch(() => {
    library.garageDefinitionsPromise = undefined;
    return [];
  });
  const vehicles = new Map(definitions.filter(row => row.kind === 'kart').map(row => [row.itemId, row]));
  return allVehicles().map(item => {
    const definition = vehicles.get(item.id);
    return { item, fields: { engineGrade: definition?.engineGrade, kartType: definition?.kartType } };
  });
}

export async function listManagedResources(type) {
  const methods = group(type);
  const rows = type === 'tracks' ? await pickerTracks() : await pickerVehicles();
  return rows.map(({ item, fields }) => {
    if (!item) return { ...fields, reason: '本版地图尚未通过 PPKDC 资源适配。', manageable: false,
      ready: false, missing: [], files: [], bytes: 0, installedBytes: 0 };
    const files = methods.dependencies(item);
    const missing = files.filter(name => !assetPresent(name));
    const bytesOf = set => set.reduce((sum, name) => sum + (assetsManifest().get(name)?.size ?? 0), 0);
    const reason = methods.availability(item);
    return {
      id: item.id, title: item.title, laps: item.laps, custom: Boolean(item.custom), reason, ...fields,
      ...(type === 'vehicles' ? { contentHash: vehicleIdentity(item) } : {}),
      ...(type === 'tracks' ? { photo: Boolean(item.thumb && (item.custom ? !reason : item.archive)) } : {}),
      blocked: registry().blocked[type].includes(item.id),
      needsCheck: needsResourceCheck(type, item, files),
      ready: !reason && missing.length === 0, missing, files,
      bytes: item.custom ? item.bytes : bytesOf(files), installedBytes: item.custom ? item.bytes : bytesOf(files) - bytesOf(missing),
    };
  });
}

async function verifyFile(path, info) {
  const result = await stat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!result || result.size !== info.size) return false;
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest('hex') === info.sha256;
}

async function saveAsset(name, input, markPending = true) {
  const info = assetsManifest().get(name);
  if (!info || !/^[a-z0-9_.@-]+$/i.test(name)) throw new TypeError('文件不在当前版本资源清单内。');
  const target = fileURLToPath(installedAsset(name));
  await mkdir(dirname(target), { recursive: true });
  const temporary = target + '.' + randomUUID() + '.part';
  try {
    let written = 0;
    await pipeline(input, new Transform({
      transform(bytes, _, callback) {
        written += bytes.length;
        if (written > info.size) return callback(new TypeError('资源文件超出清单大小。'));
        callback(null, bytes);
      },
    }), createWriteStream(temporary, { flags: 'wx' }));
    if (!(await verifyFile(temporary, info))) throw new TypeError('资源长度或 SHA-256 与版本清单不一致。');
    await rename(temporary, target);
    const next = structuredClone(registry());
    if (markPending && !next.pending.includes(name)) {
      next.pending.push(name);
      writeRegistry(next);
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function importContainer(name, input) {
  await saveAsset(name, input);
  return { name };
}

async function fetchAsset(name, markPending) {
  const info = assetsManifest().get(name);
  if (assetPresent(name) && await verifyFile(installedAsset(name), info)) return;
  if (!/^[\w.-]+\/[\w.-]+$/.test(assetRepository) || !/^[\w-][\w.-]*$/.test(assetRef)) {
    throw new TypeError('GitHub 资源仓库或版本引用无效。');
  }
  const upstream = 'https://media.githubusercontent.com/media/' + assetRepository + '/' + assetRef + '/mirror/p3553/';
  await saveAsset(name, Readable.from(upstreamAssetBytes(info, upstream), { objectMode: false }), markPending);
}

export async function prepareNativeAssets(names) {
  if (!Array.isArray(names) || !names.length || names.length > 32 ||
      names.some(name => typeof name !== 'string' || !/^[a-z0-9_.@-]+$/i.test(name) || !assetsManifest().has(name))) {
    throw new TypeError('原版实机资源列表无效。');
  }
  const unique = [...new Set(names)];
  for (const name of unique) await fetchAsset(name, false);
  return { files: unique };
}

function testVehicle(data) {
  const spec = data && {
    spec: data.physics, visual: data.visual, dimensions: data.dimensions,
  };
  return spec;
}

async function testRace(road, vehicle, resource) {
  const race = await createRace(road, vehicle, resource ? { vehicleData: testVehicle(resource) } : undefined);
  try {
    for (let i = 0; i < 8; i += 1) race.step(4);
    if (!Number.isFinite(race.state().speedKmh)) throw new TypeError('图车未通过物理步进验证。');
  } finally {
    race.dispose();
  }
}

async function verifyVehicle(vehicle) {
  const preferred = trackById(defaultSelection.track);
  const track = preferred && !trackAvailability(preferred) ? preferred : allTracks().find(row => !trackAvailability(row));
  if (!track) throw new TypeError('请先准备一张可训练地图，以验证车辆可以实际运行。');
  await testRace(await loadNodeRoad(track.id), vehicle.id, vehicle.custom ? vehicle : undefined);
}

export async function enableResource(type, id) {
  const methods = group(type);
  const item = methods.get(id);
  if (!item || item.reason) throw new TypeError(item?.reason ?? '未登记的图车。');
  for (const name of methods.dependencies(item)) await fetchAsset(name, true);
  if (type === 'tracks') {
    const reader = await archiveReader(item.archive, [item.path]);
    await testRace(await decodeSelectedTrack(await reader.read(item.path), item), defaultSelection.kart);
  } else await verifyVehicle(item);
  const next = structuredClone(registry());
  next.blocked[type] = next.blocked[type].filter(value => value !== item.id);
  if (!next.verified[type].includes(item.id)) next.verified[type].push(item.id);
  writeRegistry(next);
  return { id: item.id };
}

export async function disableResource(type, id) {
  const methods = group(type);
  const item = methods.get(id);
  if (!item) throw new TypeError('未登记的图车。');
  const next = structuredClone(registry());
  if (item.custom) {
    delete next[type][item.id];
    const files = type === 'tracks' ? ['track.rho', 'thumb.png'] : ['model.glb'];
    // An interrupted removal leaves orphaned bytes, which a retry or import can reclaim.
    writeRegistry(next);
    for (const name of files) await rm(resourceFile(type, String(item.id), name), { force: true });
    return { id: item.id, freed: item.bytes };
  }
  if (!next.blocked[type].includes(item.id)) next.blocked[type].push(item.id);
  const remaining = new Set();
  for (const [key, method] of Object.entries(groups)) {
    for (const row of method.list()) {
      if (!row.custom && !row.reason && !next.blocked[key].includes(row.id)) {
        const files = method.dependencies(row);
        const required = key === 'tracks' ? trackFiles(row, false) : files;
        if (required.length && required.every(assetPresent) && !needsResourceCheck(key, row, required)) {
          for (const file of files) remaining.add(file);
        }
      }
    }
  }
  writeRegistry(next);
  let freed = 0;
  for (const name of methods.dependencies(item)) {
    if (remaining.has(name) || !assetPresent(name)) continue;
    await rm(installedAsset(name));
    freed += assetsManifest().get(name).size;
  }
  return { id: item.id, freed };
}

async function storeCustom(type, item, files) {
  const next = structuredClone(registry());
  const existing = group(type).get(item.id);
  if (existing) {
    if (existing.contentHash !== item.contentHash) throw new TypeError('同一资源编号已安装不同内容。');
    return { id: item.id };
  }
  const stored = [];
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const target = resourceFile(type, String(item.id), name);
      await mkdir(dirname(target), { recursive: true });
      await rm(target, { force: true });
      await writeFile(target, bytes, { flag: 'wx' });
      stored.push(target);
    }
    next[type][item.id] = item;
    writeRegistry(next);
  } catch (error) {
    for (const file of stored) await rm(file, { force: true });
    throw error;
  }
  return { id: item.id };
}

export async function importCustomMap(bytes) {
  let total = 0;
  unzipSync(bytes, { filter(entry) {
    total += entry.originalSize;
    if (total > 48 * 1024 ** 2 || !/^(?:map\.json|design\.json|card\.png|thumb\.png|track_custom_[a-z0-9_-]+\.rho)$/i.test(entry.name)) {
      throw new TypeError('地图包大小或成员不合规。');
    }
    return false;
  } });
  const { container, design, summary, thumb } = await decodeMapPackage(bytes);
  const id = 'custom_' + design.id;
  if (!resourceId(id) || summary.items) throw new TypeError('请输入有效的自定义计时地图，当前支持无道具箱的路线。');
  const data = new Blob([container]);
  const source = { name: 'track_' + id + '.rho', size: data.size, arrayBuffer: () => data.arrayBuffer(),
    slice: (start, end) => data.slice(start, end) };
  const reader = new RhoReader(source, await scanRhoArchiveIndex(source));
  const item = {
    id, title: design.name, folder: id, mode: 'speed', laps: design.laps, path: 'track.1s',
    archive: 'custom~' + id, custom: true, ...(thumb ? { thumb: 'ppkdc-thumb.png' } : {}),
    theme: design.theme, difficulty: design.difficulty, files: summary.files,
    roadExtent: Number.isFinite(summary.roadExtent) ? Math.min(20_000, summary.roadExtent) : undefined,
    fileHash: summary.sha256, contentHash: hashValue(JSON.stringify([summary.sha256, design.laps])),
    bytes: container.length + (thumb?.length ?? 0),
  };
  await testRace(await decodeSelectedTrack(await reader.read(item.path), item), 373);
  return storeCustom('tracks', item, { 'track.rho': container, ...(thumb ? { 'thumb.png': thumb } : {}) });
}

function readModel(value) {
  if (typeof value !== 'string' || value.length > 12 * 1024 ** 2 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) {
    throw new TypeError('车型需要内嵌的 GLB 模型。');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 24 || bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) {
    throw new TypeError('车模 GLB 无效。');
  }
  const length = bytes.readUInt32LE(12);
  const binaryChunk = length + 20;
  if (length % 4 || binaryChunk + 8 > bytes.length || bytes.readUInt32LE(binaryChunk + 4) !== 0x004e4942 ||
      binaryChunk + 8 + bytes.readUInt32LE(binaryChunk) !== bytes.length) throw new TypeError('车模 GLB 已损坏。');
  const metadata = JSON.parse(bytes.toString('utf8', 20, 20 + length));
  if (!metadata.meshes?.length || !metadata.nodes?.length || !metadata.scenes?.length ||
      metadata.extensionsRequired?.length || metadata.buffers?.length !== 1 ||
      [...metadata.buffers, ...(metadata.images ?? [])].some(row => row.uri)) {
    throw new TypeError('车模需要可显示的场景，网格和贴图须内嵌在 GLB 中。');
  }
  const pending = [...(metadata.scenes[metadata.scene ?? 0]?.nodes ?? [])];
  const visited = new Set();
  let hasGeometry = false;
  while (pending.length && !hasGeometry) {
    const index = pending.pop();
    if (!Number.isInteger(index) || visited.has(index)) continue;
    const node = metadata.nodes[index];
    if (!node) continue;
    visited.add(index);
    pending.push(...(node.children ?? []));
    hasGeometry = metadata.meshes[node.mesh]?.primitives?.some(primitive => {
      const accessor = metadata.accessors?.[primitive.attributes?.POSITION];
      const view = metadata.bufferViews?.[accessor?.bufferView];
      if (!view || view.buffer !== 0 || accessor.type !== 'VEC3' || accessor.componentType !== 5126 ||
          !Number.isSafeInteger(accessor.count) || accessor.count < 3) return false;
      const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
      const end = start + (accessor.count - 1) * (view.byteStride ?? 12) + 12;
      return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 &&
        end <= Math.min(bytes.readUInt32LE(binaryChunk), (view.byteOffset ?? 0) + view.byteLength);
    });
  }
  if (!hasGeometry) throw new TypeError('在车模默认场景中找不到可绘制的车体网格。');
  return bytes;
}

export async function importCustomVehicle(data) {
  if (data?.format !== 'ppkdc-kart-v1' || !Number.isInteger(data.id) || data.id < 2_000_000_000 ||
      data.id > 2_147_483_647 || typeof data.title !== 'string' || !data.title.trim() || data.title.length > 80) {
    throw new TypeError('车型包需要 ppkdc-kart-v1 格式、名称和自定义编号。');
  }
  const model = readModel(data.glb);
  const base = bundledVehicleSpecCatalog().lookup(data.baseVehicle ?? 373, 7).spec;
  const overrides = data.physics ?? {};
  if (typeof overrides !== 'object' || Array.isArray(overrides) || Object.entries(overrides).some(([key, value]) =>
    typeof base[key] !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1_000_000)) {
    throw new TypeError('车辆物理参数无效。');
  }
  const dimensions = { rawHalfWidth: 0.9, rawHalfLength: 1.5, rawHeight: 1, scaleX: 1, scaleY: 1 };
  for (const [key, value] of Object.entries(data.dimensions ?? {})) {
    if (!Object.hasOwn(dimensions, key) || !Number.isFinite(value) || value < .25 || value > 4) {
      throw new TypeError('车辆碰撞尺寸无效。');
    }
    dimensions[key] = value;
  }
  const physics = { ...base, ...overrides };
  if (physics.mass <= 0 || physics.forwardAccel <= 0) throw new TypeError('车辆质量及向前加速参数须为正数。');
  const visual = { autoChargeLowSpeed: 100, driftGaugeReset: true, wheelPosition: .85 };
  const fileHash = hashValue(model);
  const item = { id: data.id, title: data.title.trim(), baseVehicle: data.baseVehicle ?? defaultSelection.kart,
    physics, dimensions, visual, custom: true, bytes: model.length,
    fileHash, contentHash: hashValue(JSON.stringify([physics, dimensions, visual, fileHash])) };
  await verifyVehicle(item);
  return storeCustom('vehicles', item, { 'model.glb': model });
}
