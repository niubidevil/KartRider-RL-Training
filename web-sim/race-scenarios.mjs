import definition from './race-scenarios.json' with { type: 'json' };

export const standardScenario = definition.standard;
const shape = (set, pattern, ticks) => ({
  id: `${set}-${pattern.id}-${ticks}-v1`,
  steps: [...pattern.before, [ticks, pattern.hold]],
});
export const debugScenarios = definition.patterns.map((pattern, index) =>
  shape('debug', pattern, definition.debugHoldTicks[index]));
export const qualificationScenarios = definition.patterns.flatMap(pattern =>
  definition.qualificationHoldTicks.map(ticks => shape('qual', pattern, ticks)));
const scenarios = new Map([standardScenario, ...debugScenarios, ...qualificationScenarios].map(item => [item.id, item]));
export const scenarioVersion = definition.version;

export function requireScenario(id) {
  const scenario = scenarios.get(id);
  if (!scenario) throw new RangeError('未知评估赛局情景。');
  return scenario;
}

export function launchScenario(race, scenario) {
  for (const [ticks, pressed] of scenario.steps) {
    for (let tick = 0; tick < ticks; ++tick) race.step(pressed);
  }
  return race.state();
}
