import { ModelBinaryCursor } from '../.runtime/KartSim-main/client/src/resources/model-binary-cursor.ts';
import { ModelObjectReader } from '../.runtime/KartSim-main/client/src/resources/model-object-reader.ts';
import { createModelRecordDecoders } from '../.runtime/KartSim-main/client/src/resources/model-record-decoders.ts';
import { bundledVehicleSpecCatalog } from '../.runtime/KartSim-main/client/src/physics/bundled.ts';
import { L6, J5, t3, yw } from '../.runtime/KartSim-main/client/src/generated/formats.js';
import { cv } from '../.runtime/KartSim-main/client/src/generated/vehicle.js';
import { loadOriginalLibrary } from './archive-files.mjs';
import { gameRevision } from './game-version.mjs';
import { legacyPhysics, originalPhysics } from './protocol.mjs';
import { vehicleAvailability, vehicleById } from './race-catalog.mjs';
import { assetPresent, hashValue, vehicleFiles, vehicleIdentity } from './resource-state.mjs';

let sourceCatalog;
const profiles = new Map();

async function loadCatalog() {
  const library = await loadOriginalLibrary();
  const { el, v90, xa } = await import('../.runtime/KartSim-main/client/src/generated/library.js');
  const items = (await library.itemTableGarageDefinitions()).filter(item => item.kind === 'kart');
  return { library, items, el, v90, xa };
}

async function clipDuration(asset) {
  const cursor = new ModelBinaryCursor(await asset.bytes());
  const sequence = new ModelObjectReader(createModelRecordDecoders(L6)).readObject(cursor).value;
  if (sequence.className !== 'KartSequence' || cursor.remaining) throw new Error('无法解析动画 ' + asset.virtualPath);
  let end = 0;
  for (const channel of sequence.channels) {
    const prs = channel.prs.value;
    if (prs.position) end = Math.max(end, prs.firstLastCache[1]);
    if (prs.rotation) end = Math.max(end, prs.firstLastCache[3]);
    if (prs.scale) end = Math.max(end, prs.firstLastCache[5]);
    const visibility = channel.visibility.value.visibility.value;
    if (visibility.kind === 'fixed' && visibility.records.length > 1) {
      const last = visibility.records.at(-1);
      end = Math.max(end, new DataView(last.buffer, last.byteOffset, last.byteLength).getUint32(0, true));
    }
  }
  return end;
}

function withProfileHash(profile) {
  return { ...profile, profileHash: hashValue(JSON.stringify(profile)) };
}

async function originalProfile(identity) {
  sourceCatalog ??= loadCatalog().catch(error => { sourceCatalog = undefined; throw error; });
  const { library, items, el, v90, xa } = await sourceCatalog;
  const matching = items.filter(item => item.itemId === identity.kart);
  if (matching.length !== 1) throw new Error('原版车库缺少唯一的车型身份。');
  const item = matching[0];
  const modelPath = `kart_/${item.internalId}/model.1s`;
  const resources = await t3(library, modelPath, item.systemKey);
  const parameter = resources.parameter;
  const model = resources.find(['model.1s']);
  if (!model || !parameter?.value?.body) throw new Error('缺少车模或本地化车型参数。');
  const { spec } = bundledVehicleSpecCatalog().createVehicleParameters(item, 7, parameter.value);
  const bounds = J5(xa(await model.bytes())).rootBounds;
  const dimensions = v90(el(bounds, spec.footprintExtent0, spec.footprintExtent1), { scaleX: 1, scaleY: 1, height: 1 });
  const { autoChargeLowSpeed, driftGaugeReset, wheelPosition, transformTime, isTransformAutoCharge } = cv(parameter.value);
  const visual = { autoChargeLowSpeed, driftGaugeReset, wheelPosition, transformTime, isTransformAutoCharge };
  const animations = yw(resources, library);
  const durations = await Promise.all(animations.map(asset => asset ? clipDuration(asset) : null));
  const clipMs = Object.fromEntries(durations.flatMap((duration, index) => duration == null ? [] : [[index, duration]]));
  return withProfileHash({ ...identity, source: 'original', engineGrade: item.engineGrade, modelPath,
    parameterPath: parameter.entry.virtualPath, spec, dimensions, visual, clipMs,
    body: Object.fromEntries(parameter.value.body.attributes.map(attr => [attr.name, attr.value])),
  });
}

export async function loadVehicleProfile(id, { physics = originalPhysics, expectedHash } = {}) {
  if (physics !== legacyPhysics && physics !== originalPhysics) throw new RangeError('未知车辆物理协议。');
  const kart = vehicleById(id);
  const reason = kart && vehicleAvailability(kart);
  if (!kart || reason) throw new RangeError(reason ?? '未登记的车型。');
  const kartHash = vehicleIdentity(kart);
  if (expectedHash != null && expectedHash !== kartHash) throw new RangeError('车型内容与记录不符。');
  const identity = { gameRevision, kart: id, kartHash, physics };
  if (kart.custom) {
    const { physics: spec, dimensions, visual } = kart;
    if (!spec || !visual || !['rawHalfWidth', 'rawHalfLength', 'rawHeight', 'scaleX', 'scaleY']
      .every(name => Number.isFinite(dimensions?.[name]) && dimensions[name] > 0) ||
      !Number.isFinite(visual.wheelPosition)) throw new RangeError('自定义车型缺少完整物理参数。');
    return withProfileHash({ ...identity, source: 'custom', spec, dimensions, visual, clipMs: {} });
  }
  if (physics === legacyPhysics) return withProfileHash({ ...identity, source: 'fixture' });
  const files = vehicleFiles(kart);
  if (!files.length || !files.every(assetPresent)) throw new RangeError(kart.title + ' · 缺少车型资源。');
  const key = gameRevision + ':' + kartHash;
  if (!profiles.has(key)) {
    profiles.set(key, originalProfile(identity).catch(error => {
      profiles.delete(key);
      throw new RangeError(kart.title + ' · ' + error.message, { cause: error });
    }));
  }
  return await profiles.get(key);
}
