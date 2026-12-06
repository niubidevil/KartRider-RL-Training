const cache = new WeakMap();
const wrap = angle => Math.atan2(Math.sin(angle), Math.cos(angle));
const yaw = vector => Math.atan2(vector.x, vector.z);

function describeSection(section) {
  const frames = section.frames;
  const spans = [];
  const bends = [];
  let distance = 0;
  let bend = null;
  for (let i = 1; i < frames.length; i++) {
    const start = frames[i - 1], end = frames[i];
    const length = Math.hypot(end.position.x - start.position.x, end.position.y - start.position.y,
      end.position.z - start.position.z);
    if (length < 0.1) continue;
    const heading = yaw(start.forward);
    const angle = wrap(yaw(end.forward) - heading);
    const span = { start: distance, end: distance + length, heading, angle };
    spans.push(span);
    distance = span.end;
    if (Math.abs(angle / length) < 0.004) {
      bend = null;
      continue;
    }
    if (!bend || Math.sign(angle) !== Math.sign(bend.angle)) {
      bend = { start: span.start, end: span.end, angle: 0 };
      bends.push(bend);
    }
    bend.end = span.end;
    bend.angle += angle;
  }
  return { heading: yaw(frames[0]?.forward ?? { x: 0, z: 1 }), spans,
    bends: bends.filter(entry => Math.abs(entry.angle) >= Math.PI / 18 && entry.end - entry.start >= 5) };
}

export function techniqueRoute(road) {
  if (!cache.has(road)) cache.set(road, road.sections.map(describeSection));
  return cache.get(road);
}

export function bendAt(profile, offset) {
  return profile.bends.find(bend => bend.start <= offset && offset < bend.end);
}

export function headingError(profile, offset, forward) {
  const span = profile.spans.find(entry => offset < entry.end) ?? profile.spans.at(-1);
  const part = span ? Math.max(0, Math.min(1, (offset - span.start) / (span.end - span.start))) : 0;
  return wrap(yaw(forward) - (span ? span.heading + part * span.angle : profile.heading));
}

export function bendPhase(bend, offset) {
  if (!bend) return 'straight';
  const fraction = (offset - bend.start) / (bend.end - bend.start);
  return fraction < 1 / 3 ? 'entry' : fraction < 2 / 3 ? 'apex' : 'exit';
}

export function nextBend(road, profiles, section, offset) {
  let distance = -offset;
  for (let visited = 0; visited < profiles.length && section !== undefined && distance < 200; visited++) {
    const next = profiles[section].bends.find(bend => bend.start + distance > 0);
    if (next) return [next.start + distance, next.angle / (next.end - next.start)];
    distance += road.sections[section].length;
    section = road.sections[section].outgoing[0]?.section;
  }
  return [null, null];
}

// Estimate the first ground intersection under the current flight velocity and gravity.
export function landingDistance(race) {
  const { body, runtime, tuning, wheels } = race.kart;
  if (wheels.grounded || !(tuning.mass > 0)) return null;
  const { position, linearVelocity: velocity } = body;
  const speed = Math.hypot(velocity.x, velocity.z);
  const gravity = runtime.massGravityForce / (tuning.mass * runtime.gravityDivisor);
  if (!(speed > 0.1 && gravity > 0)) return null;
  let previous = position;
  for (let step = 1; step <= 20; step++) {
    const seconds = step * 0.1;
    const point = { x: position.x + velocity.x * seconds, y: position.y + velocity.y * seconds - gravity * seconds ** 2 / 2,
      z: position.z + velocity.z * seconds };
    const move = { x: point.x - previous.x, y: point.y - previous.y, z: point.z - previous.z };
    if (move.y < 0) {
      const hit = race.track.rayQuery(previous, move, false);
      if (hit) return speed * (seconds - 0.1 * (1 - hit.fraction));
    }
    previous = point;
  }
  return null;
}
