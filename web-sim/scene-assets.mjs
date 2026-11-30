import { archiveReader } from './archive-files.mjs';
import { requireTrack, vehicleById, vehicleAvailability } from './race-catalog.mjs';
import { archiveInfo, modelFiles, trackFiles, trackIdentity, vehicleFolder, vehicleIdentity } from './resource-state.mjs';
import { gameRevision } from './game-version.mjs';

const textures = /\.(?:png|dds|jpg|tga)$/i;

function filesFrom(name, filter) {
  const archive = archiveInfo(name);
  return archive?.files.filter(file => filter(file.path)).map(file => ({ archive: archive.name, path: file.path })) ?? [];
}

function checkHash(expected, actual) {
  if (expected && expected !== actual) throw new RangeError('图车资源已变化，请重新选择该局。');
}

async function trackScene(id, expected) {
  const track = requireTrack(id);
  const hash = trackIdentity(track);
  checkHash(expected, hash);
  if (track.custom) {
    const reader = await archiveReader(track.archive);
    checkHash(hash, trackIdentity(requireTrack(id)));
    return { hash, model: { archive: track.archive, path: track.path }, textures: reader.files.filter(row => textures.test(row.path))
      .map(row => ({ archive: track.archive, path: row.path })) };
  }
  const primary = archiveInfo(track.archive);
  const folder = track.path.slice(0, track.path.lastIndexOf('/') + 1).toLowerCase();
  const preferred = filesFrom(track.archive, name => name.toLowerCase().startsWith(folder) && textures.test(name));
  const extras = trackFiles(track).filter(name => name !== 'track_common.rho' && name.startsWith('theme_'));
  return { hash, model: { archive: primary.name, path: track.path },
    textures: [...preferred, ...extras.reverse().flatMap(name => filesFrom(name, path => textures.test(path)))] };
}

function vehicleScene(id, expected) {
  const vehicle = vehicleById(Number(id));
  const reason = vehicle && vehicleAvailability(vehicle);
  if (!vehicle || reason) throw new RangeError(reason ?? '未登记的车型。');
  const hash = vehicleIdentity(vehicle);
  checkHash(expected, hash);
  if (vehicle.custom) return { hash, glb: '/api/kart/glb?' + new URLSearchParams({ kart: vehicle.id, hash }), textures: [] };
  const files = modelFiles(vehicleFolder(vehicle));
  const model = files.find(item => /(?:^|\/)model\.1s$/i.test(item.path));
  if (!model) throw new RangeError('该车型缺少 KartSim 车模索引。');
  return { hash, model, textures: files.filter(item => textures.test(item.path)) };
}

async function scene(kind, id, expected) {
  if (kind === 'track') return trackScene(id, expected);
  if (kind === 'vehicle') return vehicleScene(id, expected);
  throw new TypeError('无效场景类型。');
}

function urlFor(kind, id, file, hash) {
  return '/api/scene/file?' + new URLSearchParams({ revision: gameRevision, kind, id, hash, archive: file.archive, file: file.path });
}

export async function describeScene(kind, id, expected) {
  const value = await scene(kind, id, expected);
  return {
    model: value.model ? urlFor(kind, id, value.model, value.hash) : value.glb, glb: Boolean(value.glb), kart: kind === 'vehicle',
    textures: value.textures.map(file => ({ path: file.path, url: urlFor(kind, id, file, value.hash) })),
  };
}

export async function readSceneAsset(kind, id, archive, file, expected) {
  const value = await scene(kind, id, expected);
  if (![value.model, ...value.textures].some(item => item?.archive === archive && item.path === file)) {
    throw new RangeError('该文件不属于当前游戏场景。');
  }
  try {
    const reader = await archiveReader(archive, [file]);
    const bytes = await reader.read(file);
    if (archive.startsWith('custom~')) checkHash(value.hash, trackIdentity(requireTrack(id)));
    return bytes;
  } catch (error) {
    if (error.code === 'ENOENT') throw new RangeError('请从资源管理准备该赛道和车型的画面资源。');
    throw error;
  }
}
