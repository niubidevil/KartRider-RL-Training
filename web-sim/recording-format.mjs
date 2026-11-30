export const recordFrameMs = 16;
export const actionMasks = new Map([[0, 1], [1, 2], [2, 4], [3, 8], [4, 16], [5, 32], [8, 64]]);

const limit = 1_800_000;

export function keyRecording(configuration, edges, outcome, durationMs) {
  return {
    format: 'ppkdc-key-edges-v1',
    configuration: { resourceVersion: 'p3553', speed: 7, personalNitro: true, garageParts: [], flyingPet: null,
      startSlot: 0, gameRevision: 'b506105df7f7891520296afed2d97b8eb62cf06d', physicsFrameMs: recordFrameMs, ...configuration },
    actionIds: { 0: 'left', 1: 'right', 2: 'forward', 3: 'brake/reverse', 4: 'drift', 5: 'nitro', 8: 'instant' },
    columns: ['milliseconds_since_GO', 'DrivingAction', 'down_1_or_up_0'],
    outcome, durationMs, edges,
  };
}

export function validateRecording(record) {
  const c = record?.configuration;
  if (!c || typeof c.track !== 'string' || !Number.isInteger(c.kart) || c.physicsFrameMs !== recordFrameMs ||
      !Number.isInteger(c.engineGrade) || c.engineGrade < 0 || c.engineGrade > 9 || c.speed !== 7 ||
      c.startSlot !== 0 || c.personalNitro !== true || c.resourceVersion !== 'p3553' || c.garageParts?.length || c.flyingPet ||
      !Array.isArray(record.edges) || record.edges.length > 800_000) throw new TypeError('按键记录的场景或格式不兼容。');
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
