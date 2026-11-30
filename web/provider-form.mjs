import { get, post } from './shared.mjs';

const presets = {
  'cc-switch': { id: 'opencode-go-flash', model: 'glm-5.3-flash', endpoint: 'http://127.0.0.1:15721/v1/chat/completions', keyEnv: '' },
  'opencode-go': { id: 'opencode-go-direct', model: 'glm-5.3-flash', endpoint: 'https://opencode.ai/inference/go/openai/v1/chat/completions', keyEnv: 'OPENCODE_API_KEY' },
  openai: { id: '', model: '', endpoint: '', keyEnv: '' },
};

export function initializeProviderForm(onSaved) {
  const form = get('provider-settings');
  const fields = form.elements;
  const status = get('provider-config-status');
  const save = form.querySelector('[type=submit]');
  let entries = [];
  let signature = '';

  function showFields(entry) {
    for (const name of ['id', 'model', 'endpoint', 'keyEnv']) fields[name].value = entry[name] ?? '';
    fields.apiKey.value = '';
    fields.id.readOnly = Boolean(fields.profile.value);
    status.removeAttribute('data-error');
    if (entry.sessionKey) status.textContent = '已有临时密钥，留空保留。';
    else status.textContent = '';
  }

  fields.profile.addEventListener('change', () => {
    const entry = entries.find(provider => provider.id === fields.profile.value);
    if (entry) fields.preset.value = entry.preset;
    showFields(entry ?? presets[fields.preset.value]);
  });
  fields.preset.addEventListener('change', () => {
    const id = fields.profile.value;
    showFields({ ...presets[fields.preset.value], ...(id ? { id } : {}) });
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    save.disabled = true;
    status.removeAttribute('data-error');
    status.textContent = '正在保存。';
    try {
      const values = Object.fromEntries(new FormData(form));
      const result = await post('/api/tuning/provider-config', values);
      fields.apiKey.value = '';
      await onSaved(result.id);
      fields.profile.value = result.id;
      fields.id.readOnly = true;
      status.textContent = '已保存。可以验证连接。';
    } catch (error) {
      status.setAttribute('data-error', '');
      status.textContent = error.message;
    } finally {
      save.disabled = false;
    }
  });
  showFields(presets[fields.preset.value]);

  return providers => {
    entries = providers;
    const key = JSON.stringify(providers.map(({ id, model }) => [id, model]));
    if (key === signature) return;
    signature = key;
    const previous = fields.profile.value;
    fields.profile.replaceChildren(new Option('新增提供方', ''), ...providers.map(({ id, model }) => new Option(id + ' · ' + model, id)));
    fields.profile.value = providers.some(({ id }) => id === previous) ? previous : '';
  };
}
