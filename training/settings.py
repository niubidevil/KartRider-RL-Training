import json
import math
from pathlib import Path

SCHEMA = json.loads(Path(__file__).with_name('settings.json').read_text(encoding='utf-8'))
DEFAULTS = {key: rule['default'] for key, rule in SCHEMA.items()}
LEGACY_DEFAULTS = {key: rule.get('legacyDefault', rule['default']) for key, rule in SCHEMA.items()}


def validated(overrides=None, *, base=None):
    overrides = overrides or {}
    values = DEFAULTS | (base or {}) | overrides
    if overrides.get('instant') is False and 'multiHeadActions' not in overrides:
        values['multiHeadActions'] = False
    if overrides.get('multiHeadActions') is True and 'instant' not in overrides:
        values['instant'] = True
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
    if (values['nSteps'] % values['batchSize'] or values['evaluationInterval'] % values['nSteps'] or
            values['nSteps'] % values['environments']):
        raise ValueError('Rollout size must divide evaluation intervals and be divisible by batch size and environment count.')
    if (values['earlyPatience'] or values['regressionPatience']) and not values['evaluationInterval']:
        raise ValueError('Stopping after evaluation requires a periodic evaluation interval.')
    if values['multiHeadActions'] and not values['instant']:
        raise ValueError('Five action heads require the instant acceleration action.')
    return values


def saved_settings(settings):
    """Missing fields in existing checkpoints use the defaults those models trained with."""
    return validated(LEGACY_DEFAULTS | (settings or {}))


def driving_settings(settings):
    return {key: settings[key] for key, rule in SCHEMA.items() if rule['group'] == '驾驶协议' and key != 'demoEpochs'}


def driving_contract(values, mode):
    return (values['engineGrade'], values['fullTicks'] if mode == 'full' else values['speedTicks'],
            mode == 'full' and values['instant'], values['startBoost'], values['nitroInventory'])


def policy_contract(values, mode):
    extended = mode == 'full' and values['extendedObservation']
    detailed = extended and values['detailedObservation']
    return (*driving_contract(values, mode), values['originalVehicle'],
            extended, detailed, detailed and values['techniqueObservation'], mode == 'full' and values['multiHeadActions'])
