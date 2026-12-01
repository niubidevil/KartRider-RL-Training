import { createHash } from 'node:crypto';
import { legacyPhysics, originalPhysics, orderedInputMap, recordFrameMs, startRuleFor } from './recording-format.mjs';

export { legacyPhysics, originalPhysics };

const token = value => typeof value === 'string' && /^[a-z0-9_-]{1,96}$/i.test(value);
const matching = length => value => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);
const hash = matching(64);
const integer = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const oneOf = (...choices) => value => choices.includes(value);
const flag = value => typeof value === 'boolean';
const protocolId = kind => value => typeof value === 'string' && new RegExp('^' + kind + ':v1:[a-f0-9]{64}$').test(value);
const arrayOf = validate => value => Array.isArray(value) && value.length >= 1 && value.length <= 256 && value.every(validate);

const schemas = {
  race: {
    gameRevision: matching(40), resourceVersion: token, track: token, trackHash: hash,
    kart: integer(1, Number.MAX_SAFE_INTEGER), kartHash: hash, vehicleProfileHash: hash,
    raceMode: token, laps: integer(1, 99), engineGrade: integer(0, 9),
    physics: oneOf(legacyPhysics, originalPhysics), physicsFrameMs: oneOf(16),
    inputMap: token, startRule: token, nitroInventory: flag,
  },
  policy: {
    raceId: protocolId('race'), observation: arrayOf(token), actionTableHash: hash,
    actionHeads: arrayOf(integer(2, 256)), decisionMs: value => integer(16, 1024)(value) && value % 16 === 0,
    normalization: value => value === 'none' || hash(value), inference: token,
  },
  evaluation: {
    raceId: protocolId('race'), policyId: protocolId('policy'),
    scenarioSetHash: hash, scoringRule: token, marginMs: integer(0, 60_000),
  },
};

export function protocolIdentity(kind, fields) {
  const schema = Object.hasOwn(schemas, kind) ? schemas[kind] : null;
  if (!schema || !fields || Object.keys(fields).some(key => !Object.hasOwn(schema, key))) {
    throw new TypeError('协议类型或字段无效。');
  }
  const definition = {};
  for (const [name, validate] of Object.entries(schema)) {
    if (!validate(fields[name])) throw new TypeError('协议字段无效：' + name);
    definition[name] = Array.isArray(fields[name]) ? [...fields[name]] : fields[name];
  }
  if (kind === 'policy' && new Set(definition.observation).size !== definition.observation.length) {
    throw new TypeError('观察字段名称须唯一。');
  }
  const digest = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  return { id: kind + ':v1:' + digest, definition };
}

export function readProtocol(kind, stored, legacyTag) {
  if (stored === undefined) {
    if (!token(legacyTag)) throw new TypeError('旧档缺少可识别的协议来源。');
    return { id: kind + ':legacy:' + legacyTag, definition: null };
  }
  const verified = protocolIdentity(kind, stored?.definition);
  if (verified.id !== stored.id) throw new TypeError('协议标识与内容不符。');
  return verified;
}

export function protocolDifferences(left, right) {
  if (left.id === right.id) return [];
  if (!left.definition || !right.definition || left.id.split(':')[0] !== right.id.split(':')[0]) return ['protocol'];
  return Object.keys(left.definition).filter(key =>
    JSON.stringify(left.definition[key]) !== JSON.stringify(right.definition[key]));
}

export function recordingProtocol(record) {
  const tagged = readProtocol('race', record.raceProtocol, legacyPhysics);
  const config = record.configuration;
  if (tagged.definition) {
    const definition = tagged.definition;
    for (const key of ['gameRevision', 'resourceVersion', 'track', 'trackHash', 'kart', 'kartHash',
      'raceMode', 'laps', 'engineGrade', 'physicsFrameMs', 'nitroInventory']) {
      if (definition[key] !== config[key]) throw new TypeError('按键配置与协议不符：' + key);
    }
    if (definition.inputMap !== orderedInputMap || typeof config.startBoost !== 'boolean' ||
        definition.startRule !== startRuleFor(definition.physics, config.startBoost)) {
      throw new TypeError('按键映射或发车规则与协议不符。');
    }
  }
  return tagged;
}

export function raceProtocol(selection, profile, settings) {
  const { gameRevision, track, trackHash, kart, kartHash, raceMode, laps } = selection;
  const { physics, profileHash: vehicleProfileHash } = profile;
  return protocolIdentity('race', { gameRevision, track, trackHash, kart, kartHash, raceMode, laps,
    vehicleProfileHash, physics, physicsFrameMs: recordFrameMs, resourceVersion: 'p3553',
    engineGrade: settings.engineGrade, nitroInventory: settings.nitroInventory,
    inputMap: orderedInputMap, startRule: startRuleFor(physics, settings.startBoost) });
}

export function policyProtocol(raceId, full, settings) {
  const observation = full ? ['speed', 'gauge', 'nitro-slots', 'drift',
    ...[4, 12, 25, 50].flatMap(distance => ['offset-' + distance, 'heading-' + distance])]
    : ['heading', 'bend', 'speed', 'cruise'];
  if (full && settings.extendedObservation) observation.push(
    ...[1, 2, 3, 4, 5].flatMap(index => ['gate-forward-' + index, 'gate-offset-' + index]),
    'ray-left-far', 'ray-left', 'ray-forward', 'ray-right', 'ray-right-far');
  const masks = full ? [0, 1, 2, 3].flatMap(steer => [0, 4, 8].flatMap(pedal =>
    [0, 16].flatMap(drift => [0, 32].map(boost => steer | pedal | drift | boost)))) : [-15, 0, 12, 25, 40];
  const actions = full && settings.instant ? [...masks, ...masks.map(mask => mask | 64)] : masks;
  const actionTableHash = createHash('sha256').update(JSON.stringify(actions)).digest('hex');
  const actionHeads = full && settings.multiHeadActions ? [4, 3, 2, 2, 2] : [actions.length];
  return protocolIdentity('policy', { raceId, observation, actionTableHash, actionHeads,
    decisionMs: (full ? settings.fullTicks ?? 4 : settings.speedTicks ?? 16) * recordFrameMs,
    normalization: 'none', inference: 'onnx-v1' });
}

export function validatePolicyBundle(metadata) {
  if (metadata.bundleVersion === undefined) return;
  if (metadata.bundleVersion !== 1 || !hash(metadata.onnxSha256)) throw new TypeError('模型推理包版本或文件散列无效。');
  const race = readProtocol('race', metadata.raceProtocol);
  const policy = readProtocol('policy', metadata.policyProtocol);
  const full = ['ppkdc-full-v1', 'ppkdc-full-v2'].includes(metadata.format);
  if ((!full && metadata.format !== 'ppkdc-speed-v1') ||
      !['gameRevision', 'track', 'trackHash', 'kart', 'kartHash', 'raceMode', 'laps']
        .every(key => metadata[key] === race.definition[key])) {
    throw new TypeError('推理包的图车或赛制身份不一致。');
  }
  const settings = metadata.settings;
  if (!settings || race.definition.engineGrade !== settings.engineGrade ||
      race.definition.startRule !== startRuleFor(race.definition.physics, settings.startBoost) ||
      race.definition.nitroInventory !== settings.nitroInventory ||
      policyProtocol(race.id, full, settings).id !== policy.id) {
    throw new TypeError('推理包的赛局或策略协议不一致。');
  }
  const actions = full ? metadata.actions : metadata.offsets;
  const { observation, actionTableHash, actionHeads, decisionMs } = policy.definition;
  if (!Array.isArray(actions) || createHash('sha256').update(JSON.stringify(actions)).digest('hex') !== actionTableHash ||
      observation.length !== metadata.observationSize || metadata.ticksPerAction * recordFrameMs !== decisionMs ||
      JSON.stringify(metadata.actionHeads ?? [actions.length]) !== JSON.stringify(actionHeads)) {
    throw new TypeError('推理包的观察、动作表或决策周期与声明不符。');
  }
}
