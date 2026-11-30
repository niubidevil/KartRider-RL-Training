import { readFile, writeFile } from 'node:fs/promises';
import { archiveReader } from '../web-sim/archive-files.mjs';
import { decodeText } from '../.runtime/KartSim-main/client/src/codecs/common.ts';

const entries = new Map();
const itemTable = await archiveReader('DataPack1');
for (const path of ['etc_/itemTable.kml', 'etc_/itemTable@cn.xml']) {
  const xml = decodeText(await itemTable.read(path));
  for (const [tag] of xml.matchAll(/<kart\b[^>]*>/gi)) {
    const row = Object.fromEntries([...tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
      .map(([, key, a, b]) => [key, a ?? b]));
    if (Number(row.id) > 0 && /^[a-z0-9_-]+$/i.test(row.name ?? '')) entries.set(Number(row.id), row.name);
  }
}
const locale = new URL('../.runtime/KartSim-main/client/src/resources/taiwan-vehicles.json', import.meta.url);
const { vehicles = [] } = JSON.parse(await readFile(locale, 'utf8'));
for (const { definition } of vehicles) {
  if (!entries.has(definition.itemId)) entries.set(definition.itemId, definition.internalId);
}
const pairs = [...entries].sort(([a], [b]) => a - b);
await writeFile(new URL('../web-sim/vehicle-assets.json', import.meta.url),
  JSON.stringify(Object.fromEntries(pairs), null, 2) + '\n');
