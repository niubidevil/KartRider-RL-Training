let sequence = 0;

export function addParameterHelp(card, caption, text, control, name) {
  if (!text) return;
  const trigger = document.createElement('button');
  const tooltip = document.createElement('span');
  tooltip.id = 'parameter-help-' + ++sequence;
  tooltip.className = 'parameter-tooltip';
  tooltip.role = 'tooltip';
  tooltip.textContent = text;
  trigger.type = 'button';
  trigger.className = 'parameter-help';
  trigger.textContent = '?';
  trigger.setAttribute('aria-label', (name || '参数') + '说明');
  trigger.setAttribute('aria-describedby', tooltip.id);
  control?.setAttribute('aria-describedby', tooltip.id);
  trigger.addEventListener('click', () => card.classList.toggle('show-help'));
  trigger.addEventListener('blur', () => card.classList.remove('show-help', 'dismiss-help'));
  trigger.addEventListener('pointerleave', () => card.classList.remove('dismiss-help'));
  trigger.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      card.classList.remove('show-help');
      card.classList.add('dismiss-help');
    }
  });
  caption.append(trigger);
  card.append(tooltip);
}

export function parameterGroup(key, rule) {
  if (key === 'environments') return '基础参数';
  if (key === 'learningRate') return 'PPO';
  return rule.group ?? '训练资源';
}

export function parameterRow(label, text) {
  const row = document.createElement('div');
  row.className = 'parameter-row';
  const hint = label.querySelector('small');
  const control = label.querySelector('input, select');
  const name = label.firstChild?.textContent?.trim();
  if (hint) hint.remove();
  row.hidden = label.hidden;
  label.hidden = false;
  if (label.id) {
    row.id = label.id;
    label.removeAttribute('id');
  }
  label.replaceWith(row);
  const caption = document.createElement('div');
  caption.className = 'parameter-caption';
  control.id ||= 'parameter-input-' + ++sequence;
  label.htmlFor = control.id;
  caption.append(label);
  row.append(caption);
  if (control.type === 'checkbox') caption.prepend(control);
  else row.append(control);
  addParameterHelp(row, caption, text ?? hint?.textContent, control, name);
  return row;
}
