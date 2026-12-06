import { recordFrameMs } from './recording-format.mjs';
import { techniqueFields } from './technique-metrics.mjs';
import { bendAt, bendPhase, headingError, landingDistance, nextBend, techniqueRoute } from './technique-route.mjs';

const seconds = recordFrameMs / 1000;
const radians = degrees => degrees * Math.PI / 180;
const percent = (count, total) => total > 0 ? 100 * count / total : null;
const ratio = (sum, total) => total > 0 ? sum / total : null;
const commandIds = { forward: 2, drift: 4 };
const smallBoostActive = runtime => runtime.physicsState === 2 && runtime.driftLifecycleB44 > 0;
const nitroActive = phase => phase === 3 || phase === 4 || phase === 10;
const phases = ['straight', 'entry', 'apex', 'exit'];
const bounded = (value, scale) => Number.isFinite(value) ? Math.max(-1, Math.min(1, value / scale)) : 0;

export const techniqueObservationFields = [
  'longitudinal-acceleration', 'lateral-acceleration', 'slip-angle-rate', 'route-heading-error',
  'next-bend-distance', 'next-bend-curvature', ...phases.map(phase => 'bend-' + phase),
  'since-drift-down', 'since-drift-up', 'since-throttle-up', 'since-drift-end',
  'since-mini-boost-end', 'mini-boost-window', 'reduced-gravity', 'mini-boost-remaining',
];

function motionChanges(current, previous) {
  if (!previous) return [null, null, null];
  const slipChange = current.slip - previous.slip;
  return [(current.forward - previous.forward) / seconds, (current.lateral - previous.lateral) / seconds,
    Math.atan2(Math.sin(slipChange), Math.cos(slipChange)) / seconds];
}

export class TechniqueAnalysis {
  constructor(race, trace, formalStart, collect = true) {
    this.race = race;
    this.profiles = techniqueRoute(race.road);
    this.trace = trace;
    this.collect = collect;
    this.totals = new Map();
    this.positions = { straight: 0, entry: 0, apex: 0, exit: 0 };
    this.counts = { opportunities: 0, used: 0, throttle: 0, empty: 0, launchSprays: 0, sprays: 0,
      doubles: 0, triples: 0, secondDrift: 0, failedDrift: 0 };
    this.overwrite = 0;
    this.chargeGain = 0;
    this.speedLost = 0;
    this.chargerGain = 0;
    this.chargerMs = 0;
    this.initial = this.previous = this.read();
    this.lastSprayEnd = null;
    this.lastSpray = null;
    this.lastDriftEnd = null;
    this.lastEdge = { driftDown: null, driftUp: null, throttleUp: null };
    this.flights = [];
    this.breaks = [];
    this.launch = formalStart && !race.practice && this.initial.ms === 0 ? { distance: 0, peak: this.initial.speed } : null;

    // The fixed-step collision resolver supplies its actual horizontal contact normal here.
    const kart = race.kart;
    const respond = kart.applyWallObstacleAngularResponse;
    if (collect && typeof respond === 'function') {
      kart.applyWallObstacleAngularResponse = normal => {
        const { x, z } = this.previous.velocity;
        const length = Math.hypot(x, z) * Math.hypot(normal.x, normal.z);
        if (length > 0 && this.wallAngle == null) {
          this.wallAngle = Math.asin(Math.min(1, Math.abs(x * normal.x + z * normal.z) / length)) * 180 / Math.PI;
        }
        return respond.call(kart, normal);
      };
    }
  }

  read() {
    const { kart, track, ticks } = this.race;
    const { runtime, state, body, tuning } = kart;
    const route = track.getRouteState(kart);
    const profile = this.profiles[route.section];
    const offset = route.localDistance;
    let charge = 0;
    if (this.collect) {
      charge = kart.mainGaugeRatio();
      for (const slot of kart.timeAttackSpeedSlots()) if (slot !== -1) charge++;
    }
    return { ms: ticks * recordFrameMs, route, bend: bendAt(profile, offset), heading: headingError(profile, offset, body.forward),
      speed: kart.displaySpeedKmh(), forward: state.forwardSpeed, lateral: state.lateralSpeed, slip: state.slipAngle,
      velocity: { x: body.linearVelocity.x, z: body.linearVelocity.z }, drift: Boolean(state.drifting),
      direction: state.driftDirection, steer: this.race.input.rawSteer, nitro: nitroActive(runtime.physicsState),
      instant: Boolean(runtime.instantAccelerationActive),
      wall: Boolean(runtime.collisionMotionHit), boost: smallBoostActive(runtime),
      window: Number.isFinite(runtime.driftLifecycleB50) ? Math.max(0, runtime.driftLifecycleB50) * 1000 : null,
      charge,
      charger: Boolean(runtime.chargerEnabled && runtime.chargerActive && tuning.chargerSystemBoosterUseCount > 0) };
  }

  add(name, value) {
    if (!Number.isFinite(value)) return;
    const sample = this.totals.get(name) ?? { sum: 0, count: 0 };
    sample.sum += value;
    sample.count++;
    this.totals.set(name, sample);
  }

  *edges(edges) {
    const ms = this.previous.ms;
    for (const { action, down } of edges) {
      if (action === commandIds.drift) {
        this.lastEdge[down ? 'driftDown' : 'driftUp'] = ms;
        if (down && this.driftGroup && (this.previous.drift || (this.lastDriftEnd !== null && ms - this.lastDriftEnd <= 1000))) {
          this.finishAttempt();
          this.driftAttempt = { accepted: false };
        }
        if (!down) this.finishAttempt();
      } else if (action === commandIds.forward && !down) this.lastEdge.throttleUp = ms;
      yield { action, down };
    }
  }

  finishAttempt() {
    if (!this.driftAttempt) return;
    this.counts.secondDrift++;
    if (!this.driftAttempt.accepted) this.counts.failedDrift++;
    this.driftAttempt = null;
  }

  commandStart(effect, runtime) {
    if (effect.kind === 'drift-start') {
      if (this.driftAttempt && runtime.driftDecay <= 0 && this.race.kart.speedRaceMode?.kind !== 'grip') {
        this.driftAttempt.accepted = true;
      }
      return null;
    }
    if (effect.kind !== 'forward-down' && effect.kind !== 'forward-up') return null;
    return { remaining: runtime.driftLifecycleB44 * 1000, active: smallBoostActive(runtime), armed: runtime.driftLifecycleB50 > 0 };
  }

  commandEnd(effect, before, runtime) {
    if (!before) return;
    const at = this.previous.ms;
    if (effect.kind === 'forward-up') {
      if (before.active && !smallBoostActive(runtime)) this.interruptedSpray = { at, remaining: before.remaining };
      return;
    }
    const armed = before.armed && !(runtime.driftLifecycleB50 > 0);
    const triggered = armed || (!before.active && smallBoostActive(runtime));
    if (!this.collect) {
      if (triggered) {
        this.interruptedSpray = null;
        this.sprayedThisTick = true;
      }
      return;
    }
    if (this.lastEdge.throttleUp !== null && at - this.lastEdge.throttleUp <= 2 * recordFrameMs) {
      this.counts.throttle++;
      if (!triggered) this.counts.empty++;
    }
    if (!triggered) return;
    if (armed) {
      if (!this.opportunity) this.counts.opportunities++;
      this.counts.used++;
      this.opportunity = false;
    }
    const uninterrupted = before.active ? before.remaining :
      this.interruptedSpray?.at === at ? this.interruptedSpray.remaining : 0;
    const gap = uninterrupted > 0 ? 0 : this.lastSprayEnd === null ? null : at - this.lastSprayEnd;
    if (this.lastSpray !== null && at - this.lastSpray <= 1000) {
      this.add('miniBoostGap', gap);
      this.add('miniBoostInterval', at - this.lastSpray);
    }
    this.overwrite += Math.max(0, uninterrupted);
    this.counts.sprays++;
    if (this.launch && at < 4000) this.counts.launchSprays++;
    if (this.driftGroup && (this.previous.drift || (this.lastDriftEnd !== null && at - this.lastDriftEnd <= 1000))) {
      this.driftGroup.sprays++;
    }
    this.lastSpray = at;
    this.interruptedSpray = null;
    this.sprayedThisTick = true;
  }

  driftGroups(current) {
    const previous = this.previous;
    const start = current.drift && (!previous.drift || current.direction !== previous.direction);
    if (start) {
      const last = this.driftGroup;
      if (last) this.closeGroup(last);
      const end = previous.drift ? current.ms : this.lastDriftEnd;
      this.driftGroup = { lap: current.route.lap, sprays: 0,
        prior: last && end !== null && current.ms - end <= 1000 && last.lap === current.route.lap ? last.sprays : null };
      this.recovering = null;
    }
    if (current.drift && current.direction * current.steer < 0 && current.direction * previous.steer >= 0 &&
        !this.recovering && Math.abs(current.slip) > radians(8)) {
      this.recovering = { started: current.ms };
    }
    if (this.recovering && (current.wall || Math.abs(current.slip) <= radians(8))) {
      if (!current.wall) this.add('steerRecovery', current.ms - this.recovering.started);
      this.recovering = null;
    }
  }

  closeGroup(group) {
    if (group.sprays >= 2) this.counts.doubles++;
    if (group.prior > 0 && group.sprays > 0 && group.prior + group.sprays >= 3) this.counts.triples++;
  }

  recordBend(current) {
    const { route, bend, heading, speed } = current;
    const active = this.bend;
    if (active && (active.bend !== bend || route.lap !== active.lap || route.section !== active.section)) {
      if (route.distance > active.distance && (route.section !== active.section || route.localDistance >= active.bend.end)) {
        this.add('entryRetention', percent(active.entryMinimum, active.speed));
        this.add('exitGain', speed - active.minimum);
        this.add('headingLead', active.lead);
        if (active.bend.end - active.bend.start >= 35) this.add('longBendSpeed', ratio(active.speedSum, active.steps));
      }
      this.bend = null;
    }
    if (!bend) {
      const next = this.profiles[route.section].bends.find(entry => entry.start > route.localDistance);
      if (!next || next.start - route.localDistance > 30 || Math.sign(heading) !== Math.sign(next.angle) || Math.abs(heading) < radians(8)) {
        this.headingLead = null;
      } else if (!this.headingLead || this.headingLead.bend !== next || this.headingLead.lap !== route.lap) {
        this.headingLead = { bend: next, lap: route.lap, at: current.ms };
      }
      return;
    }
    const phase = bendPhase(bend, route.localDistance);
    if (!this.bend && phase === 'entry') {
      this.bend = { bend, section: route.section, lap: route.lap, distance: route.distance,
        speed, minimum: speed, entryMinimum: speed, speedSum: 0, steps: 0,
        lead: this.headingLead?.bend === bend ? current.ms - this.headingLead.at : 0 };
      this.headingLead = null;
    }
    if (!this.bend) return;
    this.bend.speedSum += speed;
    this.bend.steps++;
    this.bend.minimum = Math.min(speed, this.bend.minimum);
    if (phase === 'entry') this.bend.entryMinimum = Math.min(speed, this.bend.entryMinimum);
  }

  boostMetrics(current) {
    const { previous } = this;
    const instant = current.instant && !previous.instant;
    if (instant) {
      this.add('instantReleaseSpeed', previous.speed);
      this.positions[bendPhase(current.bend, current.route.localDistance)]++;
      this.flights.push({ end: previous.ms + 400, start: previous.speed, peak: current.speed });
    }
    for (const window of this.flights) {
      window.peak = Math.max(window.peak, current.speed);
      if (current.ms >= window.end) this.add('instantGain', window.peak - window.start);
    }
    while (this.flights[0]?.end <= current.ms) this.flights.shift();

    if (previous.drift && current.bend) {
      if (instant) this.breaks.push({ metric: 'instantDriftBreak', end: current.ms + 160, bend: current.bend });
      if (current.nitro && !previous.nitro) this.breaks.push({ metric: 'nitroDriftBreak', end: current.ms + 160, bend: current.bend });
    }
    if (!this.breaks.length) return;
    this.breaks = this.breaks.filter(event => {
      if (event.bend !== current.bend || current.wall ||
          (this.lastEdge.driftUp !== null && this.lastEdge.driftUp >= event.end - 160 - recordFrameMs)) return false;
      if (!current.drift || current.ms >= event.end) {
        this.add(event.metric, current.drift ? 0 : 100);
        return false;
      }
      return true;
    });
  }

  step() {
    const current = this.read();
    const { previous } = this;
    if (previous.boost && !current.boost && !this.sprayedThisTick) {
      this.lastSprayEnd = this.interruptedSpray?.at ?? current.ms;
    }
    if (previous.drift && !current.drift) this.lastDriftEnd = current.ms;
    if (this.collect) this.recordStep(current, previous);
    this.beforePrevious = previous;
    this.previous = current;
    this.wallAngle = null;
    this.interruptedSpray = null;
    this.sprayedThisTick = false;
  }

  recordStep(current, previous) {
    const speedLoss = Math.max(0, previous.speed - current.speed);
    const charge = Math.max(0, current.charge - previous.charge);
    if ((current.drift || previous.drift) && speedLoss > 0) {
      this.chargeGain += charge;
      this.speedLost += speedLoss;
    }
    if (previous.charger) {
      this.chargerMs += recordFrameMs;
      this.chargerGain += current.charge - previous.charge;
      if (current.wall && (!previous.wall || this.wallAngle != null)) this.add('chargerWallLoss', percent(speedLoss, previous.speed));
    }
    if (this.launch && current.ms <= 4000) {
      this.launch.distance = current.route.distance - this.initial.route.distance;
      this.launch.peak = Math.max(this.launch.peak, current.speed);
    }
    if (current.window > 0 && !this.opportunity) this.counts.opportunities++;
    this.opportunity = current.window > 0;
    this.recordBend(current);
    this.driftGroups(current);
    this.boostMetrics(current);
    if (this.trace) this.trace(current.ms, this.row(current, speedLoss));
  }

  observation() {
    const current = this.previous;
    const { route, ms } = current;
    const [longitudinal, lateral, slipRate] = motionChanges(current, this.beforePrevious);
    const [distance, curvature] = nextBend(this.race.road, this.profiles, route.section, route.localDistance);
    const phase = bendPhase(current.bend, route.localDistance);
    const age = at => at === null ? 1 : bounded(ms - at, 1000);
    const { runtime } = this.race.kart;
    return [
      bounded(longitudinal, 40), bounded(lateral, 40), bounded(slipRate, 20), bounded(current.heading, Math.PI),
      distance === null ? 1 : bounded(distance, 200), bounded(curvature, 0.2), ...phases.map(key => Number(key === phase)),
      age(this.lastEdge.driftDown), age(this.lastEdge.driftUp), age(this.lastEdge.throttleUp), age(this.lastDriftEnd),
      age(this.lastSprayEnd), bounded(current.window, 1000), Number(runtime.gravityDivisor > 1),
      current.boost ? bounded(runtime.driftLifecycleB44, 1) : 0,
    ];
  }

  row(current = this.previous, speedLoss = 0) {
    const { race } = this;
    const { ms, route } = current;
    const age = at => at === null ? null : ms - at;
    const [distance, curvature] = nextBend(race.road, this.profiles, route.section, route.localDistance);
    const { runtime, tuning } = race.kart;
    const cooldown = tuning.instAccelGaugeCooldownTime;
    const anchor = runtime.instantWallCooldownAnchorMs;
    const row = [
      ...motionChanges(current, current === this.previous ? null : this.previous),
      current.heading, bendPhase(current.bend, route.localDistance), distance, curvature, landingDistance(race),
      age(this.lastEdge.driftDown), age(this.lastEdge.driftUp), age(this.lastEdge.throttleUp), age(this.lastDriftEnd),
      current.window, age(this.lastSprayEnd), cooldown > 0 ? (anchor > 0 ? Math.max(0, cooldown - (race.now - anchor)) : 0) : null,
      Number.isFinite(runtime.gravityDivisor) ? Number(runtime.gravityDivisor > 1) : null,
      this.wallAngle ?? null, current.wall ? speedLoss : null,
    ];
    return row.map(value => typeof value === 'number' ? (Number.isFinite(value) ? value : null) : value);
  }

  result() {
    const mean = name => {
      const sample = this.totals.get(name);
      return sample ? sample.sum / sample.count : null;
    };
    const { counts, driftGroup } = this;
    const launch = this.previous.ms >= 4000 ? this.launch : null;
    const resolved = counts.opportunities - Number(Boolean(this.opportunity));
    return { version: 1, fields: techniqueFields, metrics: {
      launchDistance: launch?.distance ?? null, launchPeak: launch?.peak ?? null, launchSprays: launch ? counts.launchSprays : null,
      headingLead: mean('headingLead'), entryRetention: mean('entryRetention'), exitGain: mean('exitGain'), longBendSpeed: mean('longBendSpeed'),
      nitroDriftBreak: mean('nitroDriftBreak'), instantDriftBreak: mean('instantDriftBreak'), steerRecovery: mean('steerRecovery'),
      secondDriftFailure: percent(counts.failedDrift, counts.secondDrift), chargePerSpeedLost: ratio(this.chargeGain, this.speedLost),
      miniBoostUse: percent(counts.used, resolved), emptyThrottle: percent(counts.empty, counts.throttle),
      miniBoostGap: mean('miniBoostGap'), miniBoostInterval: mean('miniBoostInterval'), miniBoostOverwrite: this.overwrite,
      doubleSprays: counts.doubles + Number((driftGroup?.sprays ?? 0) >= 2),
      tripleSprays: counts.triples + Number(driftGroup?.prior > 0 && driftGroup.sprays > 0 && driftGroup.prior + driftGroup.sprays >= 3),
      instantReleaseSpeed: mean('instantReleaseSpeed'), instantReleasePosition: Object.values(this.positions).some(Boolean) ? this.positions : null,
      instantGain: mean('instantGain'), chargerGain: ratio(this.chargerGain * 1000, this.chargerMs), chargerWallLoss: mean('chargerWallLoss'),
    } };
  }
}
