import json
import math
from pathlib import Path

SCHEMA = json.loads(Path(__file__).with_name('settings.json').read_text(encoding='utf-8'))
DEFAULTS = {key: rule['default'] for key, rule in SCHEMA.items()}


def validated(overrides=None):
    values = DEFAULTS | (overrides or {})
    for key, value in values.items():
        rule = SCHEMA.get(key)
        if rule is None:
            raise ValueError(f'Unknown training setting: {key}')
        default = rule['default']
        if type(default) is bool:
            valid = type(value) is bool
        else:
            entries = value if isinstance(default, list) else [value]
            valid = isinstance(entries, list) and 0 < len(entries) <= 20 and all(
                type(n) in (int, float) and math.isfinite(n) and rule['min'] <= n <= rule['max']
                and ('step' in rule or float(n).is_integer()) for n in entries)
            if isinstance(default, list) and valid:
                valid = len(set(entries)) == len(entries)
        if not valid:
            raise ValueError(f'Invalid training setting: {key}')
    if values['nSteps'] % values['batchSize'] or values['evaluationInterval'] % values['nSteps']:
        raise ValueError('Rollout size must be divisible by batch size and divide the evaluation interval.')
    if values['earlyPatience'] and not values['evaluationInterval']:
        raise ValueError('Early stopping requires periodic evaluation.')
    return values


def driving_contract(values, mode):
    return (values['engineGrade'], values['fullTicks'] if mode == 'full' else values['speedTicks'],
            mode == 'full' and values['instant'], values['startBoost'], values['nitroInventory'])
