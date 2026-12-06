export const techniqueFields = [
  'longitudinalAcceleration', 'lateralAcceleration', 'slipAngleRate', 'routeHeadingError',
  'bendPhase', 'nextBendDistance', 'nextBendCurvature', 'landingDistance',
  'sinceDriftDownMs', 'sinceDriftUpMs', 'sinceThrottleUpMs', 'sinceDriftEndMs',
  'miniBoostWindowMs', 'sinceMiniBoostEndMs', 'instantWallCooldownMs', 'reducedGravity',
  'wallContactAngle', 'wallSpeedLoss',
];

export const techniqueMetrics = [
  ['起步', [
    ['launchDistance', '前 4 秒行驶距离', ' m'], ['launchPeak', '前 4 秒峰值', ' km/h'],
    ['launchSprays', '前 4 秒小喷', ' 次'],
  ]],
  ['顺势与最佳化', [
    ['headingLead', '预偏车头提前量', ' ms'], ['entryRetention', '入弯最低保速率', '%'],
    ['exitGain', '出弯净提速', ' km/h'],
  ]],
  ['拖漂', [
    ['longBendSpeed', '大弯平均车速', ' km/h'], ['nitroDriftBreak', '换氮气时断拖率', '%'],
    ['instantDriftBreak', '开三段时断拖率', '%'],
  ]],
  ['快拉、反拖与断漂', [
    ['steerRecovery', '换向回正耗时', ' ms'], ['secondDriftFailure', '二次起漂失败率', '%'],
    ['chargePerSpeedLost', '每掉 1 km/h 的集气量', ' 槽'],
  ]],
  ['小喷与连喷', [
    ['miniBoostUse', '小喷机会利用率', '%'], ['emptyThrottle', '空按率', '%'],
    ['miniBoostGap', '喷火空档', ' ms'], ['miniBoostInterval', '触发间隔', ' ms'],
    ['miniBoostOverwrite', '提前覆盖损失', ' ms'], ['doubleSprays', '一漂两喷', ' 次'],
    ['tripleSprays', '两漂三喷', ' 次'],
  ]],
  ['三段', [
    ['instantReleaseSpeed', '释放时车速', ' km/h'], ['instantReleasePosition', '释放位置', ''],
    ['instantGain', '释放后净提速', ' km/h'],
  ]],
  ['迅系赋能', [
    ['chargerGain', '赋能期净集气速率', ' 槽/秒'], ['chargerWallLoss', '赋能蹭墙掉速率', '%'],
  ]],
];

export const bendPhases = { straight: '直道', entry: '入弯', apex: '弯中', exit: '出弯' };

export function recordedTechniqueScores(value) {
  if (value?.version !== 1 || !value.metrics) return null;
  const metrics = {};
  for (const [, group] of techniqueMetrics) {
    for (const [key] of group) {
      const item = value.metrics[key];
      if (key === 'instantReleasePosition' && item && Object.keys(bendPhases).every(phase =>
        Number.isSafeInteger(item[phase]) && item[phase] >= 0)) {
        metrics[key] = Object.fromEntries(Object.keys(bendPhases).map(phase => [phase, item[phase]]));
      } else metrics[key] = Number.isFinite(item) ? item : null;
    }
  }
  return { version: 1, fields: techniqueFields, metrics };
}
