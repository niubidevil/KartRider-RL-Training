import schema from '../training/settings.json' with { type: 'json' };
import { usesTechniqueObservation } from './observations.mjs';

export { schema };
export const defaults = Object.fromEntries(Object.entries(schema).map(([key, rule]) => [key, rule.default]));
const archiveDefaults = Object.fromEntries(Object.entries(schema).map(([key, rule]) => [key, rule.legacyDefault ?? rule.default]));
export const archivedSettings = settings => ({ ...archiveDefaults, ...settings });
const drivingKeys = Object.keys(schema).filter(key => schema[key].group === '驾驶协议' && key !== 'demoEpochs');
export const drivingSettings = settings => Object.fromEntries(drivingKeys.map(key => [key, settings[key]]));
export const customFormat = 'ppkdc-training-parameters-v1';
export const customSchema = Object.fromEntries([
  ...Object.entries(schema).filter(([key]) => !['speedTicks', 'trainingCruises'].includes(key)),
  ['learningRate', { label: '学习率', default: 0.0003, min: 0.000001, max: 0.01, step: 0.000001, launch: true }],
  ['seed', { label: '随机种子', default: 17, min: 0, max: 4294967295, launch: true }],
  ['cores', { label: 'CPU 核心上限', default: 1, min: 1, max: 8, launch: true }],
]);

function parameterError(key, message) {
  return Object.assign(new TypeError(message), { parameter: key });
}

export function validateSeeds(seeds, continuingModel) {
  if (!Array.isArray(seeds) || !seeds.length || seeds.length > 8 || new Set(seeds).size !== seeds.length ||
      !seeds.every(value => Number.isInteger(value) && value >= 0 && value <= customSchema.seed.max)) {
    throw parameterError('seeds', '请输入 1 至 8 个不同的随机种子。');
  }
  if (continuingModel && seeds.length > 1) throw parameterError('seeds', '续练同一模型时请选择一个种子。');
}

export function validateCustomParameters(profile) {
  if (profile?.format !== customFormat || !profile.parameters || typeof profile.parameters !== 'object' ||
      Array.isArray(profile.parameters) || !Object.keys(profile.parameters).length ||
      Object.keys(profile).some(key => key !== 'format' && key !== 'parameters')) {
    throw new TypeError('参数文件需要格式 ' + customFormat + ' 和至少一个参数。');
  }
  const settings = {};
  const launch = {};
  for (const [key, entry] of Object.entries(profile.parameters)) {
    const rule = Object.hasOwn(customSchema, key) && customSchema[key];
    if (!rule || !entry || typeof entry !== 'object' || Array.isArray(entry)) throw new TypeError('不支持的参数 · ' + key);
    const { value, min, max } = entry;
    const valid = typeof rule.default === 'boolean' ? typeof value === 'boolean' && Object.keys(entry).length === 1 :
      [min, max, value].every(n => Number.isFinite(n) && (rule.step || Number.isInteger(n))) &&
      rule.min <= min && min <= value && value <= max && max <= rule.max && Object.keys(entry).length === 3;
    if (!valid) throw parameterError(key, rule.label + '的范围或数值无效。');
    (rule.launch ? launch : settings)[key] = value;
  }
  return { settings, launch };
}

// A change to one control also applies its prerequisite. Explicit pairs are validated as supplied.
export function applySettingOverrides(base, overrides) {
  const settings = { ...base, ...overrides };
  if (overrides.instant === false && !Object.hasOwn(overrides, 'multiHeadActions')) settings.multiHeadActions = false;
  if (overrides.multiHeadActions === true && !Object.hasOwn(overrides, 'instant')) settings.instant = true;
  return settings;
}

export function validateSettings(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw new TypeError('训练参数格式无效。');
  const settings = applySettingOverrides(defaults, overrides);
  for (const [key, value] of Object.entries(settings)) {
    const rule = Object.hasOwn(schema, key) && schema[key];
    const entries = Array.isArray(rule?.default) ? value : [value];
    const valid = typeof rule?.default === 'boolean' ? typeof value === 'boolean'
      : Array.isArray(entries) && entries.length > 0 && entries.length <= 20 && new Set(entries).size === entries.length &&
        entries.every(n => Number.isFinite(n) && n >= rule?.min && n <= rule?.max && (rule.step || Number.isInteger(n)));
    if (!valid) throw parameterError(key, (rule?.label ?? key) + '超出支持范围。');
  }
  if (settings.nSteps % settings.batchSize || settings.evaluationInterval % settings.nSteps || settings.nSteps % settings.environments) {
    throw parameterError('nSteps', '采样步数须能被批量大小和环境数整除，阶段评估间隔须与采样步数对齐。');
  }
  if ((settings.earlyPatience || settings.regressionPatience) && !settings.evaluationInterval) {
    throw parameterError('evaluationInterval', '按评估结果停止需要开启阶段评估。');
  }
  if (settings.multiHeadActions && !settings.instant) throw parameterError('instant', '五头动作需要开启瞬时加速键。');
  return settings;
}

export const contract = (settings, mode) => [settings.engineGrade, settings[mode === 'full' ? 'fullTicks' : 'speedTicks'],
  mode === 'full' && settings.instant, settings.startBoost === true, settings.nitroInventory === true,
  ...(settings.originalVehicle ? ['original'] : []),
  ...(mode === 'full' && settings.extendedObservation ? ['extended'] : []),
  ...(mode === 'full' && settings.extendedObservation && settings.detailedObservation ? ['detailed'] : []),
  ...(mode === 'full' && usesTechniqueObservation(settings) ? ['technique'] : []),
  ...(mode === 'full' && settings.multiHeadActions ? ['multi'] : []),
].join('/');
