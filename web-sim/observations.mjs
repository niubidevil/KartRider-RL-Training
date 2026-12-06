import { techniqueObservationFields } from './technique-analysis.mjs';

export const lookAheadDistances = [4, 12, 25, 50];
export const observationGateCount = 5;
export const shortRayAngles = [-0.8, -0.4, 0, 0.4, 0.8];

const roadRayAngles = [-90, -60, -40, -25, -12, 0, 12, 25, 40, 60, 90];
const roadRayDirections = roadRayAngles.map(degrees => {
  const radians = degrees * Math.PI / 180;
  return { forward: Math.cos(radians), right: Math.sin(radians), range: Math.abs(degrees) >= 60 ? 30 : 80 };
});
const roadRaySteps = [2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 8, 8, 8];
const extraVehicleFields = [
  'forward-speed', 'lateral-speed', 'vertical-speed', 'yaw-rate', 'pitch', 'roll', 'steering',
  'drifting', 'drift-direction', 'drift-time', 'slip-angle', 'boost-time', 'start-boost-active', 'wall-contact',
  'drift-boost-active', 'nitro-active', 'dual-boost-active', 'transformed', 'instant-gauge', 'instant-active',
  'charger-enabled', 'charger-pending', 'charger-active', 'charger-time', 'start-boost-window',
  'previous-steer', 'previous-pedals', 'previous-nitro', 'previous-instant', 'airborne',
];
const gateNumbers = Array.from({ length: observationGateCount }, (_, i) => i + 1);

export const usesTechniqueObservation = settings =>
  Boolean(settings.extendedObservation && settings.detailedObservation && settings.techniqueObservation);

export function observationFields(full, settings) {
  const { extendedObservation, detailedObservation } = settings;
  if (!full) return ['heading', 'bend', 'speed', 'cruise'];
  const fields = ['speed', 'gauge', 'nitro-slots', 'drift',
    ...lookAheadDistances.flatMap(distance => ['offset-' + distance, 'heading-' + distance])];
  if (!extendedObservation) return fields;
  fields.push(...gateNumbers.flatMap(index => ['gate-forward-' + index, 'gate-offset-' + index]),
    'ray-left-far', 'ray-left', 'ray-forward', 'ray-right', 'ray-right-far');
  if (detailedObservation) fields.push(...extraVehicleFields,
    ...gateNumbers.flatMap(index => ['gate-height-' + index, 'gate-normal-forward-' + index, 'gate-normal-right-' + index]),
    ...roadRayAngles.map(angle => 'road-ray-distance-' + angle), ...roadRayAngles.map(angle => 'road-ray-drop-' + angle),
    'last-lap', 'finish-distance');
  if (usesTechniqueObservation(settings)) fields.push(...techniqueObservationFields);
  return fields;
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const groundProbe = { x: 0, y: -7, z: 0 };
const fallProbe = { x: 0, y: -30, z: 0 };
const finishDistances = new WeakMap();

function distancesToBoundary(road, finalLap) {
  const distances = road.sections.map(() => Infinity);
  for (let pass = 0; pass < road.sections.length; pass++) {
    let changed = false;
    for (const [index, section] of road.sections.entries()) {
      for (const edge of section.outgoing) {
        const crossesBoundary = edge.section === road.firstSection || (finalLap && edge.gate.final);
        const distance = section.length + (crossesBoundary ? 0 : distances[edge.section]);
        if (distance >= distances[index]) continue;
        distances[index] = distance;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return distances;
}

function finishObservation(road, route, laps) {
  if (route.lap > laps) return [0, 0];
  if (!finishDistances.has(road)) finishDistances.set(road, {
    lap: distancesToBoundary(road, false), final: distancesToBoundary(road, true),
  });
  const { lap, final } = finishDistances.get(road);
  const last = route.lap === laps;
  let remaining = (last ? final : lap)[route.section] - route.localDistance;
  if (!last) {
    remaining += final[road.firstSection];
    const fullLaps = laps - route.lap - 1;
    if (fullLaps > 0) remaining += fullLaps * lap[road.firstSection];
  }
  if (!Number.isFinite(remaining)) {
    const courseLength = Number.isFinite(lap[road.firstSection]) ? lap[road.firstSection] : final[road.firstSection];
    remaining = Number.isFinite(courseLength) ? courseLength * Math.max(1, laps - route.lap + 1) : 0;
  }
  return [Number(last), Math.max(0, remaining) / 1000];
}

function roadBoundary(track, position, ground, dx, dz, range) {
  let { x, z } = position;
  let y = ground;
  let distance = 0;
  for (const interval of roadRaySteps) {
    const step = Math.min(interval, range - distance);
    const move = { x: dx * step, y: 0, z: dz * step };
    const nextX = x + move.x;
    const nextZ = z + move.z;
    const nextGround = track.rayQuery({ x: nextX, y: y + 3, z: nextZ }, groundProbe, false)?.point.y;
    if (nextGround !== undefined) move.y = nextGround - y;
    const wall = track.rayQuery({ x, y: y + 0.6, z }, move, true);
    if (wall) return [(distance + step * wall.fraction) / 80, 0];
    if (nextGround === undefined) {
      let onRoad = 0;
      let offRoad = step;
      for (let search = 0; search < 3; search++) {
        const mid = (onRoad + offRoad) / 2;
        if (track.rayQuery({ x: x + dx * mid, y: y + 3, z: z + dz * mid }, groundProbe, false)) onRoad = mid;
        else offRoad = mid;
      }
      return [(distance + onRoad) / 80, 1];
    }
    distance += step;
    if (distance >= range) break;
    x = nextX;
    y = nextGround;
    z = nextZ;
  }
  return [range / 80, 0];
}

export function appendDetailedObservation(values, race, route, gates, input, decisionTicks) {
  const { kart, track, road, lapTarget } = race;
  const { body, state, runtime, tuning } = kart;
  const { position, forward, right } = body;
  const ground = track.rayQuery({ ...position, y: position.y + 1 }, fallProbe, false)?.point.y ?? position.y;
  const phase = runtime.physicsState;
  const chargerCapacity = tuning.chargerSystemBoosterUseCount;
  const chargerEnabled = runtime.chargerEnabled && chargerCapacity > 0;
  const chargerActive = chargerEnabled && runtime.chargerActive;
  values.push(state.forwardSpeed / 60, state.lateralSpeed / 20, body.linearVelocity.y / 20,
    clamp(state.yawRate / 3, -2, 2), forward.y * 2, right.y * 2, state.steering * 5,
    Number(state.drifting), state.driftDirection, Math.min(state.driftTime, 2) / 2, clamp(state.slipAngle, -1.5, 1.5),
    Math.min(state.boostTime, 3) / 3, Number(phase === 1), Number(race.ticks - race.lastWallTick < decisionTicks),
    Number(phase === 2), Number(phase === 3 || phase === 4), Number(phase === 10),
    Number([2, 4, 5, 6].includes(runtime.animationSlot)),
    tuning.instAccelGaugeLength > 0 ? runtime.instantGauge / tuning.instAccelGaugeLength : 0,
    Number(runtime.instantAccelerationActive), Number(Boolean(chargerEnabled)),
    chargerEnabled ? clamp(runtime.chargerPendingUses / chargerCapacity, 0, 1) : 0, Number(Boolean(chargerActive)),
    chargerActive ? clamp((runtime.chargerExpiryMs - runtime.currentUpdateMs) / Math.max(1, tuning.chargerSystemUseTime), 0, 1) : 0,
    Number(input.startWindow),
    input.steer, input.pedals, input.nitro, input.instant, clamp((position.y - ground) / 5, 0, 1));

  const forwardLength = Math.hypot(forward.x, forward.z) || 1;
  const rightLength = Math.hypot(right.x, right.z) || 1;
  const fx = forward.x / forwardLength;
  const fz = forward.z / forwardLength;
  const rx = right.x / rightLength;
  const rz = right.z / rightLength;
  for (const gate of gates) {
    if (!gate) values.push(0, 0, 0);
    else values.push(clamp((gate.position.y - position.y) / 30, -2, 2),
      gate.normal.x * fx + gate.normal.z * fz, gate.normal.x * rx + gate.normal.z * rz);
  }
  const rays = roadRayDirections.map(direction => roadBoundary(track, position, ground,
    fx * direction.forward + rx * direction.right, fz * direction.forward + rz * direction.right, direction.range));
  values.push(...rays.map(([distance]) => distance), ...rays.map(([, drop]) => drop), ...finishObservation(road, route, lapTarget));
}
