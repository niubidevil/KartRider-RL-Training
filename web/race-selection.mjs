import { pinnedGameRevision } from '../web-sim/recording-format.mjs';
import { get, raceClock, request } from './shared.mjs';

let tracks = new Map();
let karts = new Map();
let track = { id: 'village_R01', title: '城镇高速公路', laps: 2 };
let kart = { id: 373, title: '正义 HT+' };
let ready = false;
let gameRevision;
let stats = {};
let applySelection;

export const currentSelection = () => ({ track: track.id, kart: kart.id });
export const selectionReady = () => ready;
export const trackFor = id => tracks.get(id);
export const kartFor = id => karts.get(Number(id));
export const catalogVersion = () => gameRevision;
export function matchesInstalledRace(member) {
  const course = trackFor(member.track), vehicle = kartFor(member.kart);
  return Boolean(course && !course.reason && vehicle && !vehicle.reason &&
    (member.gameRevision ?? pinnedGameRevision) === gameRevision &&
    (member.trackHash == null || member.trackHash === course.contentHash) &&
    (member.kartHash == null || member.kartHash === vehicle.contentHash) &&
    (member.laps == null || member.laps === course.laps) &&
    (member.raceMode == null || member.raceMode === course.raceMode));
}
export const trackLine = row => row.id + ' · ' + row.laps + ' 圈' + (row.practice ? ' · 独立计时练习' : '');

export function selectRace(configuration) {
  const nextTrack = trackFor(configuration.track);
  const nextKart = kartFor(configuration.kart);
  if (!nextTrack || nextTrack.reason || !nextKart || nextKart.reason) throw new Error('请先准备这组图车资源。');
  track = nextTrack;
  kart = nextKart;
  ready = true;
  sessionStorage.setItem('ppkdc-race', JSON.stringify(currentSelection()));
  return applySelection?.();
}

export const selectionTitle = ({ track: id = 'village_R01', kart: vehicle = 373 } = currentSelection()) =>
  (trackFor(id)?.title ?? id) + ' / ' + (kartFor(vehicle)?.title ?? vehicle);

export function updateTrackStats(values) { stats = values; }

export function trackScore(id) {
  const score = stats[id];
  return [score?.time && 'AI ' + raceClock(score.time), score?.active && '训练中'].filter(Boolean).join(' · ');
}

export async function reloadCatalog(wanted = currentSelection()) {
  const catalog = await (await request('/api/catalog')).json();
  gameRevision = catalog.gameRevision;
  tracks = new Map(catalog.tracks.map(row => [row.id, row]));
  karts = new Map(catalog.vehicles.map(row => [row.id, row]));
  const firstReady = (items, ...preferred) => preferred.find(row => row && !row.reason) ??
    [...items.values()].find(row => !row.reason);
  const course = firstReady(tracks, trackFor(wanted?.track), trackFor(track.id));
  const vehicle = firstReady(karts, kartFor(wanted?.kart), kartFor(kart.id));
  ready = Boolean(course && vehicle);
  if (course) track = course;
  if (vehicle) kart = vehicle;
  for (const id of ['course-picker', 'kart-picker', 'live-track-picker', 'live-kart-picker']) get(id).disabled = false;
  dispatchEvent(new CustomEvent('ppkdc-catalog'));
  if (ready) return applySelection?.();
  get('header-track-state').textContent = '待安装图车';
}

export async function initializeSelection(onChange) {
  applySelection = () => {
    get('catalog-course-title').textContent = track.title;
    get('course-picker').title = track.title;
    get('catalog-course-spec').textContent = trackLine(track);
    get('catalog-current-kart').textContent = kart.title + ' · ' + kart.id;
    get('kart-picker').title = kart.title + ' · ' + kart.id;
    return onChange(track, kart);
  };
  get('demo-preset').addEventListener('click', () => {
    const course = trackFor('village_R01');
    const vehicle = kartFor(1587);
    if (course && !course.reason && vehicle && !vehicle.reason) void selectRace({ track: course.id, kart: vehicle.id });
  });
  let stored;
  try { stored = JSON.parse(sessionStorage.getItem('ppkdc-race')); } catch { /* Discard invalid selection. */ }
  try { await reloadCatalog(stored); }
  catch { get('header-track-state').textContent = '目录读取失败'; }
}
