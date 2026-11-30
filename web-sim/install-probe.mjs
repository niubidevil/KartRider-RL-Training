import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gameRoot, registerGameImports } from './game-version.mjs';

registerGameImports();
const [{ archiveReader }, { attribute, decodeBinaryXml }] = await Promise.all([
  import('./archive-files.mjs'), import('../.runtime/KartSim-main/client/src/codecs/binary-xml.ts'),
]);
const common = await archiveReader('track_common.rho', ['track@zz.bml']);
const official = decodeBinaryXml(await common.read('track@zz.bml')).children.map(node => ({
  id: attribute(node, 'id'), folder: attribute(node, 'folder'), laps: Number(attribute(node, 'laps')),
  mode: attribute(node, 'gameType'),
}));
const taiwan = JSON.parse(await readFile(join(gameRoot, 'client/src/resources/taiwan-tracks.json'), 'utf8')).tracks;
const selected = new Map();
for (const row of [...official, ...taiwan.map(row => ({ ...row, mode: row.gameType }))]) {
  if (typeof row.id !== 'string' || !/^[a-z0-9_-]+$/i.test(row.id)) continue;
  selected.set(row.id.toLowerCase(), { laps: Number.isInteger(row.laps) && row.laps > 0 ? row.laps : undefined,
    folder: row.folder, mode: row.mode, modelFile: row.modelFile });
}
await writeFile(join(gameRoot, 'ppkdc-course-metadata.json'), JSON.stringify(Object.fromEntries(selected)));
const { allTracks, defaultSelection, trackAvailability, trackById } = await import('./race-catalog.mjs');
const preferred = trackById(defaultSelection.track);
const track = preferred && !trackAvailability(preferred) ? preferred : allTracks().find(row => !trackAvailability(row));
if (!track) throw new Error('当前版本没有可用于验证的地图。');
console.log(JSON.stringify({ track: track.id, kart: defaultSelection.kart, laps: track.laps }));
