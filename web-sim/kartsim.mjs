import { RhoReader } from '../.runtime/KartSim-main/client/src/codecs/rho.ts';
import { AL } from '../.runtime/KartSim-main/client/src/generated/driving.js';
import { y9, YW } from '../.runtime/KartSim-main/client/src/generated/formats.js';
import { T2 as Group } from '../.runtime/KartSim-main/client/src/generated/vendor.js';
import { _L } from '../.runtime/KartSim-main/client/src/generated/world.js';
import { DrivingAction, DrivingInputAccumulator } from '../.runtime/KartSim-main/client/src/input/driving-input.ts';
import { bundledVehicleSpecCatalog } from '../.runtime/KartSim-main/client/src/physics/bundled.ts';
import { vehiclePhysicsParameters } from '../.runtime/KartSim-main/client/src/driving/physics-parameters.ts';
import { NormalRaceCoordinator } from '../.runtime/KartSim-main/client/src/vehicle/normal-race-coordinator.ts';
import { itemGameOnly } from '../.runtime/KartSim-main/client/src/resources/track-model-admission.ts';
import { movableObjectType } from '../.runtime/KartSim-main/client/src/vehicle/track-object-admission.ts';
import { WarpNextController } from '../.runtime/KartSim-main/client/src/vehicle/warp-next-controller.ts';
import { mL as beginReset, wL as advanceReset, pr as resetState, gL as kartVisible } from '../.runtime/KartSim-main/client/src/generated/vehicle.js';
import { advanceCheckpointReset } from '../.runtime/KartSim-main/client/src/timeattack/checkpoint-reset.ts';
import { legacyPhysics, originalPhysics } from './recording-format.mjs';
import { VehicleTransform } from './vehicle-transform.mjs';
import { claimShortcut, courseShortcuts, practiceStart } from './practice-start.mjs';
import { appendDetailedObservation, lookAheadDistances, observationGateCount, shortRayAngles, usesTechniqueObservation } from './observations.mjs';
import { TechniqueAnalysis } from './technique-analysis.mjs';

export const trackId = 'village_R01';
export const archiveName = 'track_village_R01.rho';
export const tickMs = 16;
export const lapTarget = 2;
export const kartId = 373;
export const controls = { left: 1, right: 2, throttle: 4, brake: 8, drift: 16, boost: 32, instant: 64 };

const timeAttack = 'time-attack';
const speedType = 7;
const engineGrade = 5;
// 与上游竞速夹具相同的车体和视觉参数。装配正式车辆资源后再做图车逐拍对齐。
const dimensions = { rawHalfWidth: 0.9, rawHalfLength: 1.5, rawHeight: 1, scaleX: 1, scaleY: 1 };
const visual = { autoChargeLowSpeed: 100, driftGaugeReset: true, wheelPosition: 0.85 };
const initialClockMs = 10_000;
export const controlBindings = [
  [controls.left, DrivingAction.SteerLeft],
  [controls.right, DrivingAction.SteerRight],
  [controls.throttle, DrivingAction.Forward],
  [controls.brake, DrivingAction.Reverse],
  [controls.drift, DrivingAction.Drift],
  [controls.boost, DrivingAction.UseItemOrBooster],
  [controls.instant, DrivingAction.GaugeState],
];

export async function loadTrack(container, index) {
  const reader = new RhoReader({
    name: archiveName,
    size: container.byteLength,
    arrayBuffer: async () => container.slice(0),
    slice: (start, end) => ({ arrayBuffer: async () => container.slice(start, end) }),
  }, index);
  return decodeTrack(await reader.read('track.1s'));
}

export function decodeTrack(bytes, selection = { id: trackId, laps: lapTarget }) {
  if (selection.extended) throw new Error('该赛道需要加载完整赛道运行时。');
  const model = y9(bytes);
  const objects = model.root.trackObjects?.filter(object => object.kind !== 'ToMovableObject' ||
    (!itemGameOnly(object) && !['itemCube', 'banana', 'ltejump', 'mine', 'mineHidden', 'waterMine', 'dummy', '<missing>']
      .includes(movableObjectType(object))));
  const road = YW({ ...model, root: { ...model.root, trackObjects: objects } }, timeAttack, {
    forceReverse: selection.reverse || /_rvs$/i.test(selection.id),
    ...(selection.roadExtent ? { roadExtent: selection.roadExtent } : {}),
  });
  if (road.roadIssues.length) throw new Error('道路材质尚未接入 · ' + road.roadIssues[0].reason);
  if (road.deferredRoadTriangles.length) throw new Error('动态路面或延迟碰撞尚未接入');
  if (road.runtimeIssues.length) throw new Error('赛道对象尚未接入 · ' + road.runtimeIssues[0]);
  const moving = objects.find(object => object.kind === 'ToMovableObject');
  if (moving) {
    throw new Error('动态碰撞尚未接入 · ' + movableObjectType(moving));
  }
  if (road.sections.length < 2 || road.sections.some(section => !section.frames.length)) {
    throw new Error('缺少完整的竞速路线。');
  }
  return { ...road, trackId: selection.id, resourceVersion: 'p3553', lapTarget: selection.laps };
}

export async function decodeSelectedTrack(bytes, selection) {
  if (!selection.extended) return decodeTrack(bytes, selection);
  const { decodeRuntimeTrack } = await import('./track-runtime.mjs');
  return decodeRuntimeTrack(bytes, selection, selection.rules);
}

export async function createRace(road, vehicle = kartId, settings) {
  const runtime = await road.createScene?.(settings?.renderTrack);
  try {
    return new Race(road, vehicle, runtime, settings);
  } catch (error) {
    runtime?.traps?.dispose();
    runtime?.scene?.dispose();
    throw error;
  }
}

export class Race {
  constructor(road, vehicle = kartId, scene, settings = {}) {
    if (road.extended && !scene) throw new Error('请用 createRace 初始化赛道运行时。');
    this.road = road;
    this.runtime = scene;
    if (!scene) this.track = new _L(road, new Group());
    if (!Number.isInteger(road.lapTarget) || road.lapTarget < 1) throw new RangeError('赛道缺少有效的比赛圈数。');
    this.lapTarget = road.lapTarget;
    this.physics = settings.physics ?? legacyPhysics;
    if (this.physics !== legacyPhysics && this.physics !== originalPhysics) throw new RangeError('未知的固定步物理协议。');
    const original = this.physics === originalPhysics;
    if (original && (settings.vehicleData?.physics !== originalPhysics || settings.vehicleData.kart !== vehicle ||
        !settings.vehicleData.spec || !settings.vehicleData.visual || !settings.vehicleData.dimensions || !settings.vehicleData.clipMs)) {
      throw new RangeError('原车物理需要与车型匹配的完整参数。');
    }
    this.vehicleSpec = settings.vehicleData?.spec ?? bundledVehicleSpecCatalog().lookup(vehicle, speedType).spec;
    this.dimensions = settings.vehicleData?.dimensions ?? dimensions;
    this.visual = settings.vehicleData?.visual ?? visual;
    this.engineGrade = settings.engineGrade ?? settings.vehicleData?.engineGrade ?? engineGrade;
    this.startBoost = settings.startBoost ?? original;
    this.nitroInventory = settings.nitroInventory ?? original;
    this.clipMs = original ? settings.vehicleData.clipMs : null;
    this.techniqueObservation = usesTechniqueObservation(settings);
    this.reset(settings.practice);
  }

  reset(practice) {
    this.techniques = null;
    this.practice = practice ? practiceStart(this.road, practice) : null;
    this.shortcutClaims = this.practice ? new Set() : null;
    if (this.practice) this.shortcuts ??= courseShortcuts(this.road);
    if (this.runtime) {
      this.coordinator?.dispose();
      const { scene, createObjects } = this.runtime;
      scene?.reset(initialClockMs);
      scene?.update(initialClockMs);
      this.track = new _L({ ...this.road, ...createObjects() }, scene?.object ?? new Group(), scene);
      this.warp = new WarpNextController();
    }
    this.kart = new AL(vehiclePhysicsParameters(this.vehicleSpec, this.visual, this.engineGrade), this.dimensions);
    this.transform = this.clipMs ? new VehicleTransform({ visual: this.visual, clipMs: this.clipMs }) : null;
    this.input = new DrivingInputAccumulator();
    this.pressed = 0;
    this.ticks = 0;
    this.lastWallTick = -Infinity;
    this.telemetry = { driftMs: 0, nitroMs: 0, instantStarts: 0 };
    this.finished = false;
    this.kart.resetFromRouteFrame(this.track.getStart());
    const position = this.kart.body.position;
    const ground = this.track.rayQuery({ ...position, y: position.y + 10 }, { x: 0, y: -100, z: 0 });
    if (ground) this.kart.body.position = { ...ground.point };
    this.track.resetRouteState(this.kart, this.kart.body.position);
    const onTag = this.warp ? tag => {
      if (tag === 'warpnext:in:next') {
        const destination = this.track.warpNextDestination(this.kart);
        this.applyWarp(this.warp.enter(tag, destination, this.now, this.road.warp));
      }
    } : undefined;
    this.coordinator = new NormalRaceCoordinator(timeAttack, this.track, this.kart, onTag, {
      isSoloMode: mode => mode === timeAttack,
      isMultiplayerMode: () => false,
    });
    if (this.runtime) {
      this.resetStage = {
        host: {
          session: { speedResetState: resetState(), coordinator: this.coordinator },
          getPhysics: () => this.kart, getTrack: () => this.track,
          kartView: { root: {} },
        },
        handleRouteSurfaceTag: tag => { this.kart.handleRouteSurfaceTag(tag); onTag(tag); },
      };
      this.runtime.traps?.attach(this.coordinator, {
        physics: this.kart, playerId: 'local',
        canTrigger: () => this.resetStage.host.session.speedResetState.phase === 0 && !this.warp.blocksDriving(),
      });
    }
    this.now = initialClockMs;
    if (this.practice) {
      const state = this.track.getRouteState(this.kart);
      this.track.routeStates.set(this.kart, { ...state, lap: 1, section: this.practice.section,
        completedDistance: this.practice.completedDistance, localDistance: 0, distance: this.practice.completedDistance });
      this.resetToActiveSection();
      if (this.practice.flying) {
        const { seed } = this.practice;
        const speed = (120 + seed % 101) / 3.6;
        const { forward } = this.track.prepareCurrentSectionReset(this.kart);
        Object.assign(this.kart.body.linearVelocity, { x: forward.x * speed, y: 0, z: forward.z * speed });
        const { runtime, tuning, state } = this.kart;
        runtime.committedGauge = Math.fround(((seed >>> 8) % 96) / 100 * tuning.driftMaxGauge);
        let boosters = (seed >>> 16) % 3;
        for (let slot = 0; slot < runtime.speedSlots.length && boosters > 0; ++slot) {
          if (runtime.speedSlots[slot] !== -1 || runtime.speedSlotDisabled?.[slot]) continue;
          runtime.speedSlots[slot] = 6;
          boosters--;
        }
        state.boostGauge = this.kart.mainGaugeRatio();
        state.nitro = runtime.speedSlots.filter(slot => slot === 6).length;
      }
      this.telemetry.shortcutClears = 0;
    }
    this.coordinator.run(this.now, this.input.snapshot());
    this.runtime?.traps?.present(this.now);
    if (this.techniqueObservation) this.techniques = new TechniqueAnalysis(this, undefined, true, false);
    return this.state();
  }

  dispose() {
    this.runtime?.traps?.dispose();
    this.coordinator.dispose();
    this.runtime?.scene?.dispose();
  }

  resetToActiveSection() {
    const pose = this.track.prepareCurrentSectionReset(this.kart);
    const ground = this.track.rayQuery({ ...pose.position, y: pose.position.y + 3 }, { x: 0, y: -12, z: 0 });
    if (!ground) throw new RangeError('练习起点下方缺少可驾驶路面。');
    this.kart.resetFromRouteFrame({ ...pose, position: ground.point });
    this.track.commitCurrentSectionReset(this.kart);
    this.track.refreshRouteProjection(this.kart, this.kart.body.position);
    this.coordinator.synchronizePositionAnchor();
    return this.state();
  }

  applyWarp(actions) {
    for (const action of actions) {
      if (action.kind === 'start-warp-presentation') {
        this.kart.setWarpPresentationActive(true);
        this.kart.setWarpPressProtected(true);
      } else if (action.kind === 'teleport') {
        this.kart.completeCheckpointPose(action.frame, action.clearMotion);
        this.kart.setWarpPressProtected(false);
        if (action.clearMotion) this.coordinator.completeWarpNextRailLanding();
        else this.coordinator.deferWarpNextRailLanding();
        this.coordinator.synchronizePositionAnchor();
      } else if (action.kind === 'finish-warp-presentation') {
        this.kart.setWarpPresentationActive(false);
        this.kart.setFullPhysicsBypass(false);
        this.kart.restoreResetInteraction();
      }
    }
  }

  state() {
    const route = this.track.getRouteState(this.kart);
    const body = this.kart.body;
    return {
      ticks: this.ticks,
      timeMs: this.ticks * tickMs,
      position: { ...body.position },
      forward: { ...body.forward },
      speedKmh: this.kart.displaySpeedKmh(),
      section: route.section,
      lap: route.lap,
      distance: route.distance,
      crashes: this.kart.runtime.resultCrashCount,
      pressed: this.pressed,
      finished: this.finished,
      ...(this.practice ? { practice: this.practice } : {}),
    };
  }

  monitorTechniques(trace, formalStart = true) {
    this.techniques = new TechniqueAnalysis(this, trace, formalStart);
    trace?.(this.ticks * tickMs, this.techniques.row());
    return this.techniques;
  }

  step(pressed, recordedEdges) {
    if (!Number.isInteger(pressed) || pressed < 0 || pressed > 127 ||
        (!recordedEdges && (pressed & controls.throttle) && (pressed & controls.brake))) {
      throw new RangeError('动作必须是 0 至 127 的按键掩码，训练动作的油门和制动不可同时按下。');
    }
    if (this.finished) return this.state();
    const previousRoute = this.practice && this.track.getRouteState(this.kart);
    const instant = this.kart.runtime.instantAccelerationActive;
    if (this.pressed !== pressed || recordedEdges?.length) {
      const changed = this.pressed ^ pressed;
      const edges = recordedEdges ?? controlBindings.filter(([bit]) => changed & bit)
        .map(([bit, action]) => ({ action, down: Boolean(pressed & bit) }));
      this.runtime?.traps?.escapeInput(edges, true);
      this.input.dispatch(this.techniques?.edges(edges) ?? edges, effect => {
        const details = this.techniques?.commandStart(effect, this.kart.runtime);
        const boost = this.startBoost && this.ticks * tickMs <= 100 &&
          (effect.kind === 'forward-down' || effect.kind === 'forward-up');
        if (boost && this.physics === legacyPhysics) this.kart.startRaceBooster();
        this.kart.handleDrivingCommand(effect, this.input.snapshot());
        this.techniques?.commandEnd(effect, details, this.kart.runtime);
        if (boost && this.physics === originalPhysics) this.kart.startRaceBooster();
      });
      this.pressed = pressed;
      this.onEdges?.(this.ticks * tickMs, edges);
    }
    this.ticks += 1;
    this.now = initialClockMs + this.ticks * tickMs;
    if (this.runtime) {
      this.track.updateMovingRoads(this.now);
      advanceCheckpointReset(this.resetStage, this.now, { advanceState: advanceReset, kartVisible });
    }
    const frame = this.coordinator.run(this.now, this.input.snapshot());
    if (this.kart.runtime.collisionMotionHit) this.lastWallTick = this.ticks;
    if (this.kart.state.drifting) this.telemetry.driftMs += tickMs;
    if (this.kart.state.boostTime > 0 && this.kart.runtime.physicsState !== 1) this.telemetry.nitroMs += tickMs;
    if (!instant && this.kart.runtime.instantAccelerationActive) this.telemetry.instantStarts += 1;
    if (this.runtime) {
      this.applyWarp(this.warp.tick(this.now));
      this.runtime.scene?.update(this.now);
      this.runtime.traps?.present(this.now);
      if (this.kart.consumeRailResetRequest()) {
        const session = this.resetStage.host.session;
        const next = beginReset(session.speedResetState);
        if (next !== session.speedResetState && this.kart.beginResetInitiation(false)) session.speedResetState = next;
      }
      this.kart.updateModeInventory();
      this.kart.consumeTrackEventEffectRequests();
      this.track.consumeExpiredEventEffects();
    }
    if (this.nitroInventory && !this.runtime) this.kart.updateModeInventory();
    this.transform?.advance(this.kart, this.now);
    if (previousRoute && claimShortcut(this.shortcuts, this.shortcutClaims, previousRoute, frame.route)) {
      this.telemetry.shortcutClears += 1;
    }
    // KartSim 首次过起跑线记为 lap 1，跑完规定圈数后 lap 才超过 lapTarget。
    this.finished = frame.route.lap > this.lapTarget;
    this.techniques?.step();
    const state = this.state();
    this.onStep?.(state);
    return state;
  }

  guide() {
    const { position, forward } = this.kart.body;
    const speed = this.kart.displaySpeedKmh();
    const lane = this.road.practiceLane?.[this.track.getRouteState(this.kart).section];
    const near = this.track.sampleRoute(this.kart, lane?.lookAhead ?? 5 + speed * 0.045);
    const far = this.track.sampleRoute(this.kart, 15 + speed * 0.15);
    if (!near.sampled || !far.sampled) throw new Error('路线缺少可采样前方点。');
    let offsetX = near.point.x - position.x;
    let offsetZ = near.point.z - position.z;
    if (lane) {
      offsetX += near.direction.z * lane.offset;
      offsetZ -= near.direction.x * lane.offset;
    }
    const angle = Math.atan2(forward.z * offsetX - forward.x * offsetZ,
      forward.x * offsetX + forward.z * offsetZ);
    const bend = Math.atan2(near.direction.z * far.direction.x - near.direction.x * far.direction.z,
      near.direction.x * far.direction.x + near.direction.z * far.direction.z);
    return { angle, bend, speed, lane };
  }

  observation(cruise) {
    const { angle, bend, speed } = this.guide();
    return [angle / Math.PI, bend / Math.PI, speed / 300, cruise / 200];
  }

  fullObservation(extended = false, detailed = false, decisionTicks = 4, technique = this.techniqueObservation) {
    const { position, forward } = this.kart.body;
    const values = [
      this.kart.displaySpeedKmh() / 300, this.kart.mainGaugeRatio(),
      this.kart.timeAttackSpeedSlots().filter(slot => slot !== -1).length / 3,
      Number(Boolean(this.pressed & controls.drift)),
    ];
    for (const distance of lookAheadDistances) {
      const sample = this.track.sampleRoute(this.kart, distance);
      if (!sample.sampled) {
        values.push(0, 0);
        continue;
      }
      const dx = sample.point.x - position.x;
      const dz = sample.point.z - position.z;
      values.push(
        (forward.z * dx - forward.x * dz) / (distance + 4),
        Math.atan2(forward.z * sample.direction.x - forward.x * sample.direction.z,
          forward.x * sample.direction.x + forward.z * sample.direction.z) / Math.PI,
      );
    }
    if (extended) {
      const route = this.track.getRouteState(this.kart);
      const gates = detailed ? [] : null;
      let section = route.section;
      for (let i = 0; i < observationGateCount; ++i) {
        const edge = this.road.sections[section]?.outgoing[0];
        section = edge?.section;
        const gate = this.road.sections[section]?.frames[0]?.position;
        gates?.push(gate && { position: gate, normal: edge.gate.normal });
        if (!gate) { values.push(0, 0); continue; }
        const x = gate.x - position.x;
        const z = gate.z - position.z;
        values.push((forward.x * x + forward.z * z) / 100, (forward.z * x - forward.x * z) / 100);
      }
      const origin = { ...position, y: position.y + 0.5 };
      for (const angle of shortRayAngles) {
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        const movement = { x: 20 * (forward.x * cos + forward.z * sin), y: 0,
          z: 20 * (forward.z * cos - forward.x * sin) };
        const hit = this.track.rayQuery(origin, movement, true);
        values.push(hit ? Math.min(1, Math.hypot(hit.point.x - origin.x, hit.point.z - origin.z) / 20) : 1);
      }
      if (detailed) {
        const steer = this.pressed & (controls.left | controls.right);
        const previousSteer = [0, -1, 1, -2 * this.input.rawSteer][steer];
        appendDetailedObservation(values, this, route, gates, {
          steer: previousSteer,
          pedals: Number(Boolean(this.pressed & controls.throttle)) - Number(Boolean(this.pressed & controls.brake)),
          nitro: Number(Boolean(this.pressed & controls.boost)),
          instant: Number(Boolean(this.pressed & controls.instant)),
          startWindow: this.startBoost && !this.practice && this.ticks * tickMs <= 100,
        }, decisionTicks);
        if (technique) {
          if (!this.techniques && this.ticks === 0) this.techniques = new TechniqueAnalysis(this, undefined, true, false);
          if (!this.techniques) throw new Error('技巧观测须从赛局重置时开始采样。');
          values.push(...this.techniques.observation());
        }
      }
    }
    return values;
  }

  followCourse(speedOffset = 0, cruiseSpeed = 110) {
    const { angle, bend, speed, lane } = this.guide();
    const target = lane ? Math.max(32, Math.min(cruiseSpeed, lane.speed + speedOffset))
      : Math.max(32, cruiseSpeed + speedOffset - 125 * Math.abs(bend) - 35 * Math.abs(angle));
    let pressed = angle > 0.025 ? controls.left : angle < -0.025 ? controls.right : 0;
    if (speed < target - 2) pressed |= controls.throttle;
    if (speed > target + (lane ? 8 : 6)) pressed |= controls.brake;
    return this.step(pressed);
  }
}
