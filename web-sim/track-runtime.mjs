import { W1, YW, y9 } from '../.runtime/KartSim-main/client/src/generated/formats.js';
import { ppkdcTrackMapOps as release } from '../.runtime/KartSim-main/client/src/generated/vehicle.js';
import { markLicenseGoal, alignLicenseFrames, alignLicenseSections } from '../.runtime/KartSim-main/client/src/license/license-course.ts';
import { itemGameOnly } from '../.runtime/KartSim-main/client/src/resources/track-model-admission.ts';
import { movableObjectType } from '../.runtime/KartSim-main/client/src/vehicle/track-object-admission.ts';
import { routeSurfaceKind } from '../.runtime/KartSim-main/client/src/world/route-tag.ts';
import { ITEM_REGISTRY, ItemIdx, decodeItemBml, itemBehaviour } from '../.runtime/KartSim-main/client/src/item/item-catalog.ts';
import { carriedHazards } from '../.runtime/KartSim-main/client/src/item/hazard-scenery-items.ts';
import { createItemHazardSource } from '../.runtime/KartSim-main/client/src/item/item-hazards.ts';
import { HazardTraps } from '../.runtime/KartSim-main/client/src/item/hazard-traps.ts';
import { buildTimedPractice, timedPracticeRoads } from './timed-practice.mjs';

const mode = 'time-attack';
const scenery = new Set(['itemCube', 'banana', 'ltejump', 'mine', 'mineHidden', 'dummy', '<missing>']);
// As in KartSim resource practice, coin pickups are mission scoring only.
const staticTypes = new Set(['ToRoad', 'ToDummy', 'ToBlackPlane', 'ToMinimap', 'ToItemCube', 'ToLucci']);
// The boss course's centre line crosses an obstacle. The original drivable lane is offset in section 81.
const practiceLanes = { mechanic_K03: { 81: { offset: -8, lookAhead: 10, speed: 102 } } };

// Retain the original matrices on the paths to moving road meshes.
function movingRoadScene(root, triangles) {
  const paths = new Set();
  for (const triangle of triangles) {
    for (let mesh = triangle.origin.mesh; mesh; mesh = mesh.parent) paths.add(mesh.node);
  }
  const nodes = new Map();
  function copy(node) {
    if (node.className === 'ReBillboard') throw new Error(`移动路面 ${node.name} 的碰撞矩阵依赖渲染相机。`);
    const projected = { ...node, children: node.children.filter(child => paths.has(child)).map(copy) };
    nodes.set(node, projected);
    return projected;
  }
  return { root: paths.size ? copy(root) : undefined, nodes };
}

function collisionSceneRoot(root, required, nodes) {
  function usesPhysics(node) {
    return required.has(node) || node.children.some(usesPhysics);
  }
  if (root.className === 'ReBillboard') {
    if (usesPhysics(root)) throw new Error(`${root.name} 的碰撞矩阵依赖原版渲染相机。`);
    return undefined;
  }
  const children = root.children.map(child => collisionSceneRoot(child, required, nodes)).filter(Boolean);
  if (children.length === root.children.length && children.every((child, index) => child === root.children[index])) return root;
  const view = { ...root, children };
  nodes.set(root, view);
  return view;
}

export async function readTrackRules(files, configPath) {
  const library = {
    files,
    loadTrackConfig: async () => configPath(),
  };
  const [railConfig, railCaptureDistance, warp] = await Promise.all([
    release.loadRailConfig(library), release.loadRailCapture(library, ''), release.loadWarp(library, ''),
  ]);
  return { railConfig, railCaptureDistance, warp };
}

export async function readHazardRules(reader) {
  return Object.fromEntries(await Promise.all(['waterMine', 'forceZone'].map(async kind => {
    const item = ITEM_REGISTRY.find(entry => entry.idx === ItemIdx[kind]);
    const definition = decodeItemBml(await reader.read(item.folder + '/item.bml'));
    return [kind, itemBehaviour(item.name, definition.bases[item.base].states)];
  })));
}

export function decodeRuntimeTrack(bytes, selection, rules = {}) {
  const model = y9(bytes);
  const road = YW(model, mode, {
    forceReverse: selection.reverse || /_rvs$/i.test(selection.id),
    consistentUvTangents: selection.folder?.startsWith('tw_'),
  });
  const practiceRoad = Object.hasOwn(timedPracticeRoads, selection.id) ? timedPracticeRoads[selection.id] : undefined;
  if (practiceRoad) Object.assign(road, buildTimedPractice(model, practiceRoad));
  const missing = road.roadIssues.filter(issue => release.unsupportedRoad(issue.descriptor, issue.mesh));
  if (missing.length) {
    const { mesh, reason } = missing[0];
    throw new Error(`道路 ${mesh.node.name || mesh.node.className} · ${reason}`);
  }
  const movingRoadTriangles = road.deferredRoadTriangles.filter(triangle =>
    release.hasDeferredRoad(triangle.roadDescriptor) &&
    !release.isDeferredRoadMaterial(triangle.roadDescriptor, triangle.origin.mesh));
  if (movingRoadTriangles.length !== road.deferredRoadTriangles.length) {
    throw new Error('道路存在未实现的延迟碰撞描述符。');
  }
  if (!road.sections.length || road.sections.some(section => !section.frames.length)) {
    throw new Error('模型没有可采样的竞速路线。');
  }
  const license = /_[LC]\d/i.test(selection.folder ?? selection.id);
  if (license) {
    markLicenseGoal(road);
    alignLicenseFrames(road);
    alignLicenseSections(road);
  }
  if (road.sections.length < 2) throw new Error('只有一个赛段，原路线没有可连续通过的起点门和计时终点门。');
  for (const section of road.sections) {
    const surface = routeSurfaceKind(section.surface);
    if (surface === 'unclosed' || surface === 'rider-school') {
      throw new Error('赛段 ' + section.sequenceIndex + ' · 缺少路段行为 ' + section.surface);
    }
  }
  const hasRail = road.collisionTriangles.some(triangle => release.hasRail(triangle.roadDescriptor));
  if (hasRail && (!rules.railConfig || !Number.isFinite(rules.railCaptureDistance))) {
    throw new Error('轨道面缺少权威 rail.bml 或对应赛道的捕获距离。');
  }
  const hazardObjects = model.root.trackObjects.filter(object => object.kind === 'ToMovableObject' && !itemGameOnly(object));
  const hazardAnchors = new Set(carriedHazards(hazardObjects)
    .filter(hazard => hazard.kind === 'waterMine' || hazard.kind === 'forceZone').map(hazard => hazard.anchor));
  const hazards = hazardObjects.filter(object => hazardAnchors.has(object.object));
  const hazardKinds = [...new Set(hazards.map(movableObjectType))];
  const hazardRules = Object.fromEntries(hazardKinds.map(kind => {
    const behaviour = rules.hazards?.[kind];
    if (!behaviour?.effectMs) throw new Error(kind + ' 的原版道具配置缺少 Affect 时长。');
    return [kind, behaviour];
  }));
  const hazardSource = hazards.length ? createItemHazardSource({ root: { kind: 'track', trackObjects: hazards } }, {
    get: idx => ({ behaviour: hazardKinds.map(kind => [ItemIdx[kind], hazardRules[kind]])
      .find(([item]) => item === idx)?.[1] }),
  }) : undefined;
  return {
    ...road, warp: rules.warp, ...(hasRail ? { railConfig: rules.railConfig,
      railCaptureDistance: rules.railCaptureDistance } : {}), hazards: hazards.length ? hazardRules : undefined, trackId: selection.id,
    resourceVersion: 'p3553', lapTarget: selection.laps, practiceRoad, practiceLane: practiceLanes[selection.id],
    movingRoadTriangles, roadIssues: [], deferredRoadTriangles: [], runtimeIssues: [], extended: true,
    async createScene(renderTrack) {
      const obstacles = [];
      const events = [];
      const offsets = new Map();
      const required = new Set(hazardAnchors);
      for (const object of model.root.trackObjects) {
        if (staticTypes.has(object.kind) || (object.kind === 'TrackObject' && object.name === 'track')) continue;
        if (object.kind !== 'ToMovableObject') {
          throw new Error(`${object.kind} ${object.name} · 缺少该对象的单人竞速逻辑。`);
        }
        const type = movableObjectType(object);
        if (itemGameOnly(object) || scenery.has(type)) continue;
        if (type === 'waterMine' || type === 'forceZone') {
          if (hazardAnchors.has(object.object)) offsets.set(object.object, object.transform);
          continue;
        }
        if (type === 'obstacle') {
          const result = release.admitMovingObject(object);
          if (result.status !== 'admit') throw new Error(`障碍 ${object.name} · ${result.reason}`);
          obstacles.push(object);
          for (const binding of result.animator.bindings) required.add(binding.node);
          offsets.set(result.renderRoot, object.transform);
        } else if (type === 'event') {
          const projection = release.parseEventProjection(object);
          if (projection.status !== 'parsed') throw new Error(`事件 ${object.name} · ${projection.reason}`);
          events.push(projection);
          for (const binding of projection.triangleBindings) {
            const node = binding.nodePreorderPath.slice(1)
              .reduce((parent, index) => parent.children[index], projection.renderRoot);
            required.add(node);
          }
          offsets.set(projection.renderRoot, object.transform);
        } else {
          throw new Error(`对象 ${object.name} · 缺少单人竞速行为 ${type}。`);
        }
      }
      let scene;
      if (renderTrack) {
        scene = await W1(model, undefined, selection.id, renderTrack.resolveTexture, {
          environment: renderTrack.environment, advanceEnvironment: false,
          additionalRoots: [...offsets.keys()], rootPoseOverrides: offsets,
        });
      } else {
        const { root, nodes } = movingRoadScene(model.root.scene, movingRoadTriangles);
        const rootPoseOverrides = new Map();
        const roots = root ? [root] : [];
        for (const [node, pose] of offsets) {
          const projected = collisionSceneRoot(node, required, nodes);
          if (!projected) continue;
          roots.push(projected);
          rootPoseOverrides.set(projected, pose);
        }
        if (roots.length) {
          scene = await W1({ root: roots[0] }, undefined, selection.id, () => {
            throw new Error('无渲染赛道运行时尝试读取纹理。');
          }, {
            environment: {}, advanceEnvironment: false, additionalRoots: roots.slice(1),
            matrixOnlyRoots: roots, rootPoseOverrides,
          });
          if (nodes.size) {
            const elements = scene.clientWorldElements;
            const bounds = scene.clientWorldBounds;
            scene.clientWorldElements = node => elements(nodes.get(node) ?? node);
            scene.clientWorldBounds = node => bounds(nodes.get(node) ?? node);
          }
        }
      }
      return {
        scene,
        traps: hazardSource ? new HazardTraps(hazardSource, scene?.clientWorldElements,
          hazardRules.waterMine?.effectMs ?? 0, hazardRules.waterMine?.escapeShieldMs ?? 0,
          undefined, hazardRules.forceZone?.effectMs ?? 0) : undefined,
        createObjects: () => ({
          obstacleAnimators: obstacles.map(object => release.admitMovingObject(object).animator),
          eventRuntimes: events.map(projection => release.makeEventRuntime(projection)),
        }),
      };
    },
  };
}
