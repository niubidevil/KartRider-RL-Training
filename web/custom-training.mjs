import { customFormat, customSchema, validateCustomParameters } from '../web-sim/training-settings.mjs';
import { get } from './shared.mjs';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function setupCustomTraining(baseValue, check, alignSteps) {
  const fields = get('custom-fields');
  const phase = get('custom-phase');
  const next = get('custom-next');
  const back = get('custom-back');
  const status = get('custom-status');
  const file = get('custom-parameter-file');
  let entries = {};
  let editingValues = false;
  let readFields;
  const align = () => alignSteps(editingValues ? readFields().nSteps?.value : undefined);

  function render() {
    phase.textContent = editingValues ? '在已选范围内填写数值。其余参数沿用当前设置。' : '先选参数和范围，再填写数值。';
    back.hidden = !editingValues;
    next.hidden = editingValues;
    const items = [];
    const read = [];
    for (const [key, entry] of Object.entries(entries)) {
      const rule = customSchema[key];
      const row = element('div');
      row.className = 'custom-parameter';
      row.append(element('strong', rule.label));
      if (typeof rule.default === 'boolean') {
        if (editingValues) {
          const label = element('label', '启用');
          const input = element('input');
          input.type = 'checkbox';
          input.checked = entry.value;
          label.className = 'check';
          label.append(input);
          row.append(label);
          read.push(() => [key, { value: input.checked }]);
        } else {
          row.append(element('small', '可选开启或关闭'));
          read.push(() => [key, entry]);
        }
      } else {
        const number = (name, value, min, max) => {
          const label = element('label', name);
          const input = element('input');
          Object.assign(input, { type: 'number', value, min, max, step: rule.step ? 'any' : 1 });
          label.append(input);
          row.append(label);
          return input;
        };
        if (editingValues) {
          const value = number('数值', entry.value, entry.min, entry.max);
          if (key === 'nSteps') value.addEventListener('input', align);
          row.append(element('small', '范围 ' + entry.min + ' 至 ' + entry.max));
          read.push(() => [key, { ...entry, value: value.valueAsNumber }]);
        } else {
          const min = number('最小值', entry.min, rule.min, rule.max);
          const max = number('最大值', entry.max, rule.min, rule.max);
          read.push(() => [key, { min: min.valueAsNumber, max: max.valueAsNumber,
            value: Math.max(min.valueAsNumber, Math.min(max.valueAsNumber, entry.value)) }]);
        }
      }
      if (!editingValues) {
        const remove = element('button', '移除');
        remove.type = 'button';
        remove.onclick = () => { entries = readFields(); delete entries[key]; render(); };
        row.append(remove);
      }
      items.push(row);
    }
    readFields = () => Object.fromEntries(read.map(field => field()));
    if (!editingValues) {
      const label = element('label', '添加参数');
      const picker = element('select');
      picker.append(new Option('选择一项', ''), ...Object.entries(customSchema)
        .filter(([key]) => !Object.hasOwn(entries, key)).map(([key, rule]) => new Option(rule.label, key)));
      picker.onchange = () => {
        if (!picker.value) return;
        const rule = customSchema[picker.value];
        const current = baseValue(picker.value);
        const value = typeof current === 'boolean' || Number.isFinite(current) ? current : rule.default;
        entries = { ...readFields(), [picker.value]: typeof value === 'boolean' ? { value } : { min: rule.min, max: rule.max, value } };
        render();
      };
      label.append(picker);
      items.unshift(label);
    }
    fields.replaceChildren(...items);
    align();
  }

  const profileOf = parameters => ({ format: customFormat, parameters });
  function current() {
    if (!editingValues) throw new TypeError('请先确认自定义参数范围。');
    const profile = profileOf(readFields());
    check(validateCustomParameters(profile));
    return profile;
  }
  next.onclick = () => {
    try {
      const proposed = readFields();
      validateCustomParameters(profileOf(proposed));
      entries = proposed;
      editingValues = true;
      status.textContent = '';
      render();
    } catch (error) { status.textContent = error.message; }
  };
  back.onclick = () => { entries = readFields(); editingValues = false; status.textContent = ''; render(); };
  file.onchange = async () => {
    try {
      const selected = file.files[0];
      if (!selected) return;
      if (selected.size > 64 * 1024) throw new TypeError('参数文件不能超过 64 KB。');
      const imported = JSON.parse(await selected.text());
      check(validateCustomParameters(imported));
      entries = imported.parameters;
      editingValues = true;
      render();
      status.textContent = '参数已导入，请确认数值。';
    } catch (error) { status.textContent = error.message; }
    finally { file.value = ''; }
  };
  get('custom-template').onclick = () => {
    const template = profileOf({ crashPenalty: { min: 0, max: 10, value: 3 }, driftReward: { min: 0, max: 1, value: 0 } });
    const link = element('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' }));
    link.download = 'ppkdc-training-parameters.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  render();
  return { profile: current, align };
}
