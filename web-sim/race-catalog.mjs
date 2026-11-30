import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { directoryOf, gameRevision, gameRoot } from './game-version.mjs';
import { pinnedGameRevision } from './recording-format.mjs';
import { assetPresent, assetsManifest, customResourceMatches, needsResourceCheck, registry, trackFiles, trackIdentity, vehicleFiles, vehicleFolder,
  vehicleIdentity } from './resource-state.mjs';

const catalog = JSON.parse(readFileSync(new URL('./race-catalog.json', import.meta.url), 'utf8'));
export const defaultSelection = { track: 'village_R01', kart: 373 };
if (gameRevision !== pinnedGameRevision) {
  const metadata = JSON.parse(readFileSync(join(gameRoot, 'ppkdc-course-metadata.json'), 'utf8'));
  const baseline = JSON.parse(readFileSync(join(directoryOf(pinnedGameRevision), 'mirror/__p3553/resources'), 'utf8'));
  const baselineHashes = new Map(baseline.files.map(file => [file.name, file.sha256]));
  catalog.tracks = catalog.tracks.map(track => {
    const own = metadata[track.id.toLowerCase()];
    const source = own ?? metadata[track.folder?.toLowerCase()];
    if (!source || track.reason) return track;
    const changedLayout = (own?.folder && own.folder.toLowerCase() !== track.folder?.toLowerCase()) ||
      (own?.modelFile && !track.path?.toLowerCase().endsWith('/' + own.modelFile.toLowerCase()) &&
        track.path?.toLowerCase() !== own.modelFile.toLowerCase());
    const changedRules = track.extended && [...trackFiles(track, false), 'track_common.rho', 'item.rho']
      .some(name => baselineHashes.get(name) !== assetsManifest().get(name)?.sha256);
    if (changedLayout || changedRules || (source.mode && track.mode && source.mode !== track.mode)) {
      return { ...track, reason: '此游戏版本更改了赛道布局或赛制，需要验证后才能使用。' };
    }
    return { ...track, laps: track.practice ? track.laps : source.laps ?? track.laps };
  });
}
const tracks = new Map(catalog.tracks.map(track => [track.id, track]));
const karts = new Map(catalog.vehicles.map(kart => [kart.id, kart]));

export const trackById = id => tracks.get(id) ??
  (Object.hasOwn(registry().tracks, id) ? registry().tracks[id] : undefined);
export const vehicleById = id => karts.get(id) ??
  (Object.hasOwn(registry().vehicles, id) ? registry().vehicles[id] : undefined);
export const allTracks = () => [...catalog.tracks, ...Object.values(registry().tracks)];
export const allVehicles = () => [...catalog.vehicles, ...Object.values(registry().vehicles)];
export const modeOf = track => track?.practice ? 'timed-practice' : 'time-attack';

export function selectionOf(row = {}) {
  return { track: row.track ?? defaultSelection.track, kart: row.kart ?? defaultSelection.kart };
}

export function sameSelection(left, right) {
  const a = selectionOf(left);
  const b = selectionOf(right);
  return a.track === b.track && a.kart === b.kart &&
    (left?.gameRevision ?? pinnedGameRevision) === (right?.gameRevision ?? pinnedGameRevision) &&
    ['trackHash', 'kartHash', 'raceMode', 'laps'].every(key =>
      left?.[key] == null || right?.[key] == null || left[key] === right[key]);
}

export function trackAvailability(track) {
  if (track.reason) return track.reason;
  if (registry().blocked.tracks.includes(track.id)) return '已从本机地图目录移除。';
  if (track.custom) return customResourceMatches('tracks', track, 'track.rho') ? null : '自定义地图缺失或校验不符。';
  const files = trackFiles(track, false);
  if (!files.length) return '当前版本缺少赛道容器。';
  const missing = files.filter(name => !assetPresent(name));
  if (missing.length) return '缺失或大小异常的资源：' + missing.join('、');
  return needsResourceCheck('tracks', track, files) ? '资源已导入，请验证启用。' : null;
}

export function vehicleAvailability(kart) {
  if (kart.reason) return kart.reason;
  if (registry().blocked.vehicles.includes(kart.id)) return '已从本机车型目录移除。';
  if (kart.custom && !customResourceMatches('vehicles', kart, 'model.glb')) return '自定义车模缺失或校验不符。';
  if (!kart.custom && needsResourceCheck('vehicles', kart, vehicleFiles(kart))) return '资源已导入，请验证启用。';
  return null;
}

export function raceCatalog() {
  return {
    tracks: allTracks().map(track => ({
      id: track.id, title: track.title, laps: track.laps, mode: track.mode, reverse: track.reverse,
      raceMode: modeOf(track), gameRevision,
      extended: track.extended, rules: track.rules, folder: track.folder, practice: track.practice,
      thumb: Boolean(track.thumb), reason: trackAvailability(track), custom: track.custom, roadExtent: track.roadExtent,
      contentHash: trackIdentity(track),
    })),
    vehicles: allVehicles().map(kart => ({
      ...kart, reason: vehicleAvailability(kart), contentHash: vehicleIdentity(kart), assetName: vehicleFolder(kart),
      visualReady: kart.custom ? !vehicleAvailability(kart)
        : vehicleFiles(kart).length > 0 && vehicleFiles(kart).every(assetPresent),
    })), gameRevision,
  };
}

export function requireTrack(id) {
  const track = trackById(id);
  if (!track) throw new RangeError('未登记的赛道。');
  const reason = trackAvailability(track);
  if (reason) throw new RangeError(track.title + ' · ' + reason);
  return track;
}

export function requireSelection(row) {
  if (row?.gameRevision && row.gameRevision !== gameRevision) throw new RangeError('请切换至任务所用的游戏端版本。');
  const selection = selectionOf(row);
  const track = requireTrack(selection.track);
  const kart = vehicleById(selection.kart);
  const reason = kart && vehicleAvailability(kart);
  if (!kart || reason) throw new RangeError(reason ?? '未登记的车型。');
  const trackHash = trackIdentity(track);
  const kartHash = vehicleIdentity(kart);
  if ((row?.trackHash && row.trackHash !== trackHash) || (row?.kartHash && row.kartHash !== kartHash)) {
    throw new RangeError('任务使用的图车与本机资源内容不一致。');
  }
  return { ...selection, gameRevision, trackHash, kartHash, laps: track.laps, raceMode: modeOf(track) };
}
