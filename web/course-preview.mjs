import { get, request } from './shared.mjs';

let pending;

export async function showCoursePreview(track) {
  pending?.abort();
  pending = new AbortController();
  const { signal } = pending;
  const photo = get('track-photo-catalog');
  const map = get('course-preview');
  const status = get('header-track-state');
  photo.hidden = true;
  map.hidden = true;
  status.textContent = '赛道就绪';
  const query = '?track=' + encodeURIComponent(track.id);
  if (track.thumb) {
    photo.src = '/api/track/photo' + query;
    try {
      await photo.decode();
      if (!signal.aborted) photo.hidden = false;
      return;
    } catch { if (signal.aborted) return; }
  }
  try {
    const [response, { decodeSelectedTrack }, { liveMap }] = await Promise.all([
      request('/api/track/model' + query, { signal }), import('../web-sim/kartsim.mjs'), import('./live-map.mjs'),
    ]);
    const road = await decodeSelectedTrack(new Uint8Array(await response.arrayBuffer()), track);
    if (!signal.aborted) {
      const frame = road.sections[0]?.frames[0];
      if (frame) liveMap(map, road)({ position: frame.position, timeMs: 0 });
      map.hidden = false;
    }
  } catch (error) {
    if (!signal.aborted) status.textContent = '赛道预览不可用';
  }
}
