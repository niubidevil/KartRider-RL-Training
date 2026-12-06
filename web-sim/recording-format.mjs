export const recordFrameMs = 16;
export const legacyPhysics = 'ppkdc-fixture-v1';
export const originalPhysics = 'kartsim-vehicle-v1';
export const orderedInputMap = 'ordered-edges-v1';
export const startRuleFor = (physics, enabled) => !enabled ? 'disabled-v1'
  : physics === originalPhysics ? 'command-first-v1' : 'boost-first-v1';
export const actionMasks = new Map([[0, 1], [1, 2], [2, 4], [3, 8], [4, 16], [5, 32], [8, 64]]);

// The terminal timeout is sampled at the end of a decision of up to 64 frames.
const limit = 1_800_000 + 63 * recordFrameMs;
export const pinnedGameRevision = 'b506105df7f7891520296afed2d97b8eb62cf06d';

export function keyRecording(configuration, edges, outcome, durationMs) {
  return {
    format: 'ppkdc-key-edges-v1',
    configuration: { resourceVersion: 'p3553', speed: 7, personalNitro: true, garageParts: [], flyingPet: null,
      startSlot: 0, gameRevision: pinnedGameRevision, physicsFrameMs: recordFrameMs, ...configuration },
    actionIds: { 0: 'left', 1: 'right', 2: 'forward', 3: 'brake/reverse', 4: 'drift', 5: 'nitro', 8: 'instant' },
    columns: ['milliseconds_since_GO', 'DrivingAction', 'down_1_or_up_0'],
    outcome, durationMs, edges,
  };
}

export function checkRaceConfiguration(record, actual) {
  const stored = record.configuration;
  if (stored.track !== actual.track || stored.kart !== actual.kart) throw new Error('记录的图车与当前赛局不一致。');
  if (stored.laps != null && stored.laps !== actual.laps) throw new Error('记录的目标圈数与当前赛制不一致。');
  if (stored.raceMode != null && stored.raceMode !== actual.raceMode) throw new Error('记录的赛制与当前赛局不一致。');
  if (stored.gameRevision != null && stored.gameRevision !== actual.gameRevision) throw new Error('请选择记录所用的游戏端版本。');
  for (const key of ['trackHash', 'kartHash']) {
    if (stored[key] && stored[key] !== actual[key]) throw new Error('记录的图车内容与本机安装资源不一致。');
  }
}

export function validateRecording(record) {
  const c = record?.configuration;
  if (!c || typeof c.track !== 'string' || !Number.isInteger(c.kart) || c.physicsFrameMs !== recordFrameMs ||
      !Number.isInteger(c.engineGrade) || c.engineGrade < 0 || c.engineGrade > 9 || c.speed !== 7 ||
      c.startSlot !== 0 || c.personalNitro !== true || c.resourceVersion !== 'p3553' || c.garageParts?.length || c.flyingPet ||
      !Array.isArray(record.edges) || record.edges.length > 800_000) throw new TypeError('按键记录的场景或格式不兼容。');
  if (c.practice !== undefined && (!['mid', 'focus', 'drill'].includes(c.practice?.kind) ||
      !Number.isSafeInteger(c.practice.section) || c.practice.section < 0 ||
      !Number.isSafeInteger(c.practice.seed) || c.practice.seed < 0 ||
      (c.practice.flying && (c.practice.flying !== true || c.practice.kind !== 'drill')))) {
    throw new TypeError('练习起点字段无效。');
  }
  let time = 0;
  for (const edge of record.edges) {
    if (!Array.isArray(edge) || edge.length !== 3 || !Number.isInteger(edge[0]) || edge[0] < time ||
        edge[0] >= limit || edge[0] % recordFrameMs || !actionMasks.has(edge[1]) || ![0, 1].includes(edge[2])) {
      throw new TypeError('按键事件时间、按键编号或按下状态无效。');
    }
    time = edge[0];
  }
  const duration = record.durationMs ?? time + recordFrameMs;
  if (!Number.isInteger(duration) || duration < time + (record.edges.length ? recordFrameMs : 0) || duration > limit || duration % recordFrameMs) {
    throw new TypeError('按键记录的时长无效。');
  }
  return duration;
}
