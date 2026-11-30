import { archiveReader } from './archive-files.mjs';
import { decodeSelectedTrack } from './kartsim.mjs';
import { defaultSelection, requireTrack } from './race-catalog.mjs';

export async function loadNodeRoad(id = defaultSelection.track) {
  const track = requireTrack(id);
  const reader = await archiveReader(track.archive, [track.path]);
  return decodeSelectedTrack(await reader.read(track.path), track);
}
