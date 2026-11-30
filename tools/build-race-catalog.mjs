import { readFile, writeFile } from 'node:fs/promises';
import { archiveReader, mirror, readArchiveIndex } from '../web-sim/archive-files.mjs';
import { prepareTrackRuntime } from '../web-sim/prepare-track-runtime.mjs';
import { attribute, decodeBinaryXml } from '../.runtime/KartSim-main/client/src/codecs/binary-xml.ts';
import { decodeText } from '../.runtime/KartSim-main/client/src/codecs/common.ts';
import { bundledVehicleSpecCatalog } from '../.runtime/KartSim-main/client/src/physics/bundled.ts';
import { trackNames } from '../.runtime/KartSim-main/client/src/i18n/catalogs/tracks.ts';
import { PRACTICE_SCENE_IDS } from '../.runtime/KartSim-main/client/src/resources/practice-scene.ts';

const client = new URL('../.runtime/KartSim-main/client/src/resources/', import.meta.url);
await prepareTrackRuntime();
const { Race, createRace, decodeTrack, trackId } = await import('../web-sim/kartsim.mjs');
const { s2, x1 } = await import('../.runtime/KartSim-main/client/src/generated/formats.js');
const { decodeRuntimeTrack, readTrackRules, readHazardRules } = await import('../web-sim/track-runtime.mjs');
const { untimedModeReasons } = await import('../web-sim/timed-practice.mjs');
const json = async url => JSON.parse(await readFile(url, 'utf8'));
const indices = await readArchiveIndex();
const manifest = await json(new URL('__p3553/resources', mirror));
const common = await archiveReader('track_common.rho');
const hazardRules = await readHazardRules(await archiveReader('item.rho'));
const railFiles = [{
  name: 'rail.bml', sourceName: 'track_common.rho', virtualPath: 'track_/common/rail.bml',
  bytes: () => common.read('rail.bml'),
}];
const attributes = async file => decodeBinaryXml(await common.read(file)).children;
const official = new Map();
const names = new Map(Object.entries(trackNames).map(([id, [title]]) => [id.toLowerCase(), { id, title }]));
for (const node of await attributes('trackLocale@cn.bml')) {
  const id = attribute(node, 'id');
  const title = attribute(node, 'name');
  if (id && title) names.set(id.toLowerCase(), { id, title });
}
for (const node of await attributes('track@zz.bml')) {
  const id = attribute(node, 'id');
  if (!id) continue;
  official.set(id.toLowerCase(), {
    id, folder: attribute(node, 'folder') ?? id, mode: attribute(node, 'gameType'),
    laps: Number(attribute(node, 'laps')) || undefined,
  });
}
for (const track of (await json(new URL('taiwan-tracks.json', client))).tracks) {
  official.set(track.id.toLowerCase(), {
    id: track.id, folder: track.folder, modelFile: track.modelFile, laps: track.laps, mode: track.gameType,
  });
  names.set(track.id.toLowerCase(), { id: track.id, title: track.title });
}

const models = new Map();
const modelsByPath = new Map();
function indexModels(archive, folderOf) {
  for (const file of archive.files) {
    const match = /(?:^|\/)track((?:_[a-z0-9]+)*|0)\.1s$/i.exec(file.path);
    const folder = match && folderOf(file.path);
    if (!folder) continue;
    const variant = match[1]?.toLowerCase() ?? '';
    const reverse = /(?:^|_)rvs(?:_|$)/i.test(variant);
    const variantName = variant.replace(/^_/, '').split('_').filter(part => part !== 'rvs').join('_');
    const id = folder + (variantName ? '__' + variantName : '') + (reverse ? '_rvs' : '');
    const directory = file.path.slice(0, file.path.lastIndexOf('/') + 1).toLowerCase();
    const thumb = archive.files.find(other => other.path.toLowerCase() === directory + 'xt_trackthumb.png');
    // The mounted DataPack overlay takes precedence over the legacy Rho entry.
    const model = { folder, variant, reverse, archive: archive.name, path: file.path, thumb: thumb?.path };
    models.set(id.toLowerCase(), { id, model });
    modelsByPath.set((folder + '/' + file.name).toLowerCase(), model);
  }
}
for (const archive of indices.rho) {
  if (/^track_(?!common\.)/i.test(archive.name)) {
    indexModels(archive, () => archive.name.slice(6, -4));
  }
}
for (const archive of indices.rho5) {
  indexModels(archive, path => /^track_\/([^/]+)\//i.exec(path)?.[1]);
}
const baseMetadata = new Map([...official.values()].filter(row => !row.modelFile).map(row => [row.folder.toLowerCase(), row]));
const entries = new Map(names);
for (const [key, metadata] of official) entries.set(key, { ...names.get(key), ...metadata });
for (const [key, { id, model }] of models) {
  const folder = model.folder.toLowerCase();
  const base = entries.get(folder) ?? baseMetadata.get(folder);
  if (!entries.has(key)) entries.set(key, {
    ...base, id, title: (model.reverse ? '[反] ' : '') + (base?.title ?? model.folder) +
      (model.variant && model.variant !== '_rvs' ? '（' + model.variant.slice(1) + '）' : ''),
  });
}

const tracks = [];
const checked = new Map();
const priorPath = process.argv[2];
const previous = new Map(priorPath ? (await json(priorPath)).tracks.map(track => [track.id, track]) : []);

function completePractice(race) {
  for (const cruise of race.road.practiceRoad ? [150] : [100, 150]) {
    race.reset();
    let best = 0;
    let progress = 0;
    const sectors = [];
    for (let tick = 0; tick < 30_000; tick++) {
      const state = race.followCourse(0, cruise);
      if (state.lap === 1 && sectors.at(-1) !== state.section) sectors.push(state.section);
      if (state.finished && (!race.road.practiceRoad ||
          (sectors.length === race.road.sections.length && sectors.every((section, index) => section === index)))) {
        return { timeMs: state.timeMs, cruise, ...(race.road.practiceRoad && {
          road: race.road.practiceRoad, sections: sectors.length, crashes: state.crashes,
        }) };
      }
      if (state.finished) break;
      if (state.distance > best + 2) {
        best = state.distance;
        progress = state.timeMs;
      }
      if (state.timeMs - progress >= 12_000) break;
    }
  }
  throw new Error('此模式的路线在独立计时中未通过起终点实跑验证。');
}

for (const [key, entry] of entries) {
  const folder = (entry.folder ?? entry.id.replace(/_rvs$/i, '')).toLowerCase();
  const base = baseMetadata.get(folder);
  const name = entry.modelFile ?? (/_rvs$/i.test(entry.id) ? 'track_rvs.1s' : 'track.1s');
  const model = entry.modelFile ? modelsByPath.get(folder + '/' + name) :
    models.get(key)?.model ?? modelsByPath.get(folder + '/' + name);
  const { id } = entry;
  const laps = id === trackId ? 2 : entry.laps || base?.laps || 1;
  const row = { id, title: entry.title ?? id, laps, mode: entry.mode ?? base?.mode, ...model };
  const original = previous.get(id);
  const specialMode = row.mode && !['item', 'speed'].includes(row.mode);
  if (original && !original.reason && original.path === row.path && original.mode === row.mode &&
      original.archive === row.archive && original.laps === row.laps && original.reverse === row.reverse) {
    tracks.push({ ...row, extended: original.extended, rules: original.rules, practice: original.practice });
    continue;
  }
  if (!model) row.reason = '缺少已挂载的赛道模型';
  else if (Object.hasOwn(untimedModeReasons, id)) row.reason = untimedModeReasons[id];
  else if (PRACTICE_SCENE_IDS.has(model.folder.replace(/^tw_/, ''))) {
    row.reason = '原版自由探索场景没有计时终点。';
  }
  else {
    const identity = [model.archive, model.path, Boolean(row.reverse || /_rvs$/i.test(id)), row.mode, row.laps].join(':');
    if (!checked.has(identity)) {
      let race;
      try {
        const reader = await archiveReader(model.archive);
        const bytes = await reader.read(model.path);
        let extended;
        let rules;
        try {
          if (specialMode) throw new Error('使用独立计时适配。');
          race = new Race(decodeTrack(bytes, row));
        } catch {
          const archiveIndex = [...indices.rho, ...indices.rho5].find(entry => entry.name === model.archive);
          const directory = model.path.slice(0, model.path.lastIndexOf('/') + 1);
          rules = await readTrackRules(railFiles, async () => {
            const config = archiveIndex.files.filter(file =>
              ['track.bml', 'track.xml'].some(name => file.path.toLowerCase() === directory.toLowerCase() + name));
            if (config.length > 1) throw new Error('同一逻辑容器有多份赛道配置。');
            const selected = config[0];
            return {
              model: { name: model.path.slice(directory.length), absenceAuthoritative: true },
              root: selected ? (selected.path.toLowerCase().endsWith('.bml')
                ? s2(await reader.read(selected.path)) : x1(await reader.read(selected.path)).root) : undefined,
            };
          });
          const road = decodeRuntimeTrack(bytes, row, { ...rules, hazards: hazardRules });
          race = await createRace(road);
          extended = true;
          rules = { railConfig: road.railConfig, railCaptureDistance: road.railCaptureDistance, warp: road.warp,
            hazards: road.hazards };
          if (!Object.values(rules).some(value => value !== undefined)) rules = undefined;
        }
        let practice;
        if (specialMode) practice = completePractice(race);
        else {
          for (let i = 0; i < 120 && !race.finished; i++) race.followCourse(0, 150);
        }
        checked.set(identity, { extended, rules, practice });
      } catch (error) {
        const reason = String(error.message).split('\n')[0];
        checked.set(identity, { reason });
      } finally {
        race?.dispose();
      }
      if (checked.size % 50 === 0) console.log('已复核运行时组合 ' + checked.size);
    }
    Object.assign(row, checked.get(identity));
  }
  tracks.push(row);
}
if (!tracks.some(row => row.id === trackId && !row.reason)) throw new Error('默认赛道未通过导入检查。');

function xmlTags(data, tag) {
  const tags = decodeText(data).matchAll(new RegExp('<' + tag + '\\b[^>]*>', 'gi'));
  return Array.from(tags, ([text]) => Object.fromEntries(
    [...text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, key, a, b]) => [key, a ?? b]),
  ));
}

const itemTable = await archiveReader('DataPack1');
const shop = await archiveReader('DataPack4');
const cars = new Map();
for (const path of ['etc_/itemTable.kml', 'etc_/itemTable@cn.xml']) {
  for (const row of xmlTags(await itemTable.read(path), 'kart')) {
    if (Number(row.id) > 0) cars.set(Number(row.id), row.name || cars.get(Number(row.id)));
  }
}
for (const row of xmlTags(await shop.read('zeta_/cn/shop/data/item.kml'), 'item')) {
  if (row.itemCatId === '3' && Number(row.itemId) > 0 && row.itemName) cars.set(Number(row.itemId), row.itemName);
}
for (const { definition } of (await json(new URL('taiwan-vehicles.json', client))).vehicles) {
  cars.set(definition.itemId, definition.title ?? definition.internalId);
}
const specs = bundledVehicleSpecCatalog();
for (const key of [...specs.captured.keys(), ...specs.supplemental.keys()]) {
  const id = Number(key.split(':')[0]);
  if (id > 0 && !cars.has(id)) cars.set(id, null);
}
const vehicles = [...cars].sort(([left], [right]) => left - right).map(([id, title]) => {
  const row = { id, title: id === 373 ? '正义 HT+' : title?.replaceAll('&amp;', '&') || '车型 #' + id };
  try {
    row.source = specs.lookup(id, 7).source;
  } catch {
    row.reason = '缺少国服标准速度（SpeedType 7）的完整参数';
  }
  return row;
});
const archiveNames = new Set(tracks.flatMap(track => track.archive ? [track.archive] : []));
const parts = Object.fromEntries(indices.rho5.filter(entry => archiveNames.has(entry.name))
  .map(entry => [entry.name, entry.parts.map(part => part.name)]));
const required = new Set([...archiveNames, ...Object.values(parts).flat()]);
const files = Object.fromEntries(manifest.files.filter(file => required.has(file.name)).map(file =>
  [file.name, { size: file.size, sha256: file.sha256 }]));
tracks.sort((left, right) => left.id.localeCompare(right.id, 'en'));
const lines = rows => rows.map(row => '    ' + JSON.stringify(row)).join(',\n');
await writeFile(new URL('../web-sim/race-catalog.json', import.meta.url), [
  '{', '  "revision": ' + JSON.stringify(manifest.revision) + ',',
  '  "tracks": [', lines(tracks), '  ],', '  "vehicles": [', lines(vehicles), '  ],',
  '  "parts": ' + JSON.stringify(parts) + ',',
  '  "files": {', Object.entries(files).map(([name, value]) =>
    '    ' + JSON.stringify(name) + ': ' + JSON.stringify(value)).join(',\n'),
  '  }', '}', '',
].join('\n'), 'utf8');
console.log({ tracks: tracks.length, eligible: tracks.filter(row => !row.reason).length,
  vehicles: vehicles.length, eligibleVehicles: vehicles.filter(row => !row.reason).length });
