import schema from '../training/settings.json' with { type: 'json' };

export { schema };
export const defaults = Object.fromEntries(Object.entries(schema).map(([key, rule]) => [key, rule.default]));

export function validateSettings(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw new TypeError('训练参数格式无效。');
  const settings = { ...defaults, ...overrides };
  for (const [key, value] of Object.entries(settings)) {
    const rule = Object.hasOwn(schema, key) && schema[key];
    const entries = Array.isArray(rule?.default) ? value : [value];
    const valid = typeof rule?.default === 'boolean' ? typeof value === 'boolean'
      : Array.isArray(entries) && entries.length > 0 && entries.length <= 20 && new Set(entries).size === entries.length &&
        entries.every(n => Number.isFinite(n) && n >= rule?.min && n <= rule?.max && (rule.step || Number.isInteger(n)));
    if (!valid) throw new TypeError((rule?.label ?? key) + '超出支持范围。');
  }
  if (settings.nSteps % settings.batchSize || settings.evaluationInterval % settings.nSteps) {
    throw new TypeError('采样步数须能被批量大小整除，阶段评估间隔须与采样步数对齐。');
  }
  if (settings.earlyPatience && !settings.evaluationInterval) throw new TypeError('提前停止需要开启阶段评估。');
  return settings;
}

export const contract = (settings, mode) => [settings.engineGrade, settings[mode === 'full' ? 'fullTicks' : 'speedTicks'],
  mode === 'full' && settings.instant, settings.startBoost === true, settings.nitroInventory === true].join('/');
