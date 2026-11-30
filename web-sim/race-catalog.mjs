import { readFileSync, statSync } from 'node:fs';

const catalog = JSON.parse(readFileSync(new URL('./race-catalog.json', import.meta.url), 'utf8'));
const resources = new URL('../.runtime/KartSim-main/mirror/p3553/', import.meta.url);
export const defaultSelection = { track: 'village_R01', kart: 373 };
const tracks = new Map(catalog.tracks.map(track => [track.id, track]));
const karts = new Map(catalog.vehicles.map(kart => [kart.id, kart]));

export const trackById = id => tracks.get(id);

export function selectionOf(row = {}) {
  return { track: row.track ?? defaultSelection.track, kart: row.kart ?? defaultSelection.kart };
}

export function sameSelection(left, right) {
  const a = selectionOf(left);
  const b = selectionOf(right);
  return a.track === b.track && a.kart === b.kart;
}

export function trackAvailability(track) {
  if (track.reason) return track.reason;
  const files = catalog.parts[track.archive] ?? [track.archive];
  const missing = files.filter(name => {
    const expected = catalog.files[name];
    return !expected || statSync(new URL(name, resources), { throwIfNoEntry: false })?.size !== expected.size;
  });
  return missing.length ? '缺失或大小异常的资源：' + missing.join('、') : null;
}

export function raceCatalog() {
  return {
    tracks: catalog.tracks.map(track => ({
      id: track.id, title: track.title, laps: track.laps, mode: track.mode, reverse: track.reverse,
      extended: track.extended, rules: track.rules, folder: track.folder, practice: track.practice,
      thumb: Boolean(track.thumb), reason: trackAvailability(track),
    })),
    vehicles: catalog.vehicles,
  };
}

export function requireTrack(id) {
  const track = tracks.get(id);
  if (!track) throw new RangeError('未登记的赛道。');
  const reason = trackAvailability(track);
  if (reason) throw new RangeError(track.title + ' · ' + reason);
  return track;
}

export function requireSelection(row) {
  const selection = selectionOf(row);
  requireTrack(selection.track);
  const kart = karts.get(selection.kart);
  if (!kart || kart.reason) throw new RangeError(kart?.reason ?? '未登记的车型。');
  return selection;
}
