import { customSchema, validateSeeds, validateSettings } from '../web-sim/training-settings.mjs';
import { get } from './shared.mjs';

function rangeHint(field, label) {
  const type = field.step === '1' ? '整数' : '数值';
  if (field.min && field.max) return label + '应为 ' + field.min + ' 至 ' + field.max + ' 之间的' + type + '。';
  if (field.min) return label + '应为大于或等于 ' + field.min + ' 的' + type + '。';
  return label + ' · ' + field.validationMessage;
}

export function seedList(form) {
  const value = form.elements.seeds.value.trim();
  return get('parameter-mode').value === 'pro' && value ? value.split(/[,，]/).map(token => Number(token.trim() || NaN)) : [];
}

export function launchFieldIssue(form, readSettings, custom) {
  const mode = get('parameter-mode');
  const invalid = form.querySelector('input:invalid, select:invalid');
  if (invalid) {
    const label = invalid.labels?.[0]?.textContent.trim() || invalid.name;
    const entry = invalid.closest('[data-key]');
    return { field: invalid, message: rangeHint(invalid, entry ? customSchema[entry.dataset.key].label + ' · ' + label : label) };
  }
  let overrides;
  try {
    if (mode.value === 'custom') overrides = custom.profile().parameters;
    else validateSettings(readSettings());
    const seeds = seedList(form);
    if (seeds.length) validateSeeds(seeds, get('training-model').value);
  } catch (error) {
    const key = error.parameter;
    const entry = key && mode.value === 'custom' ? form.querySelector('[data-key="' + CSS.escape(key) + '"]') : null;
    const field = entry?.querySelector('input') || (key && form.elements.namedItem(key)) ||
      (mode.value === 'custom' ? get('custom-next') : mode);
    const rule = customSchema[key === 'seeds' ? 'seed' : key];
    const range = rule && Number.isFinite(rule.min) ? '可填 ' + rule.min + ' 至 ' + rule.max + (rule.step ? '。' : ' 之间的整数。') : '';
    return { field, message: error.message + range };
  }
  // These launch options still apply when the professional fields are folded away.
  for (const key of ['seed', 'cores', 'learningRate']) {
    const input = form.elements.namedItem(key);
    const { min, max, step, label } = customSchema[key];
    const value = overrides?.[key]?.value ?? input.valueAsNumber;
    if (!Number.isFinite(value) || value < min || value > max || (!step && !Number.isInteger(value))) {
      return { field: input, message: rangeHint(input, label) };
    }
  }
}

export function focusLaunchField(field) {
  if (field.closest('.standard-fields[hidden]')) {
    const mode = get('parameter-mode');
    mode.value = 'pro';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const group = field.closest('details');
  if (group) group.open = true;
  field.focus({ preventScroll: true });
  field.scrollIntoView({ block: 'center' });
  if (field.matches('input[type=number], input[type=text]')) field.select();
}
