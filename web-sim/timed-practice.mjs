import { buildTrackCourseGraph } from '../.runtime/KartSim-main/client/src/resources/track-course-graph.ts';

// These arenas contain separate authored cyclic roads. Their default mode courses
// are different, and their race table does not assign a lap count.
export const timedPracticeRoads = Object.freeze({
  forest_B01: 'RoadObj01',
  ice_B01: 'RoadObj01',
  village_B01: 'RoadObj01',
  village_B02: 'RoadObj01',
  village_B03: 'RoadObj01',
  village_B04: 'RoadObj01',
  village_F01: 'RoadObj03',
});

export const untimedModeReasons = Object.freeze({
  factory_D01: '死斗模式以击倒得分或时限结算。原 ToRoad 为非循环，布局没有独立圈速终点。',
  god_D01: '死斗模式以击倒得分或时限结算。原 ToRoad 为非循环，布局没有独立圈速终点。',
  ice_D01: '死斗模式以击倒得分或时限结算。原 ToRoad 为非循环，布局没有独立圈速终点。',
  northeu_D01: '死斗模式以击倒得分或时限结算。原 ToRoad 为非循环，布局没有独立圈速终点。',
  forest_F01: '夺旗原路线在赛段 2→3 断开约 380 米，资源内没有独立的循环 ToRoad。',
  ice_F01__xmas: '夺旗原路线在赛段 2→3 断开约 1,482 米，资源内没有独立的循环 ToRoad。',
  sword_F01: '夺旗原路线在赛段 1→2 断开约 340 米，资源内没有独立的循环 ToRoad。',
  tomb_F01: '夺旗路线的 4 道门集中在约 6 米内。2,141 米的绕场段没有外围检查门，无法据此核验整圈。',
});

export function buildTimedPractice(model, roadName) {
  const objects = model.root.trackObjects;
  const candidates = objects.filter(object => object.kind === 'ToRoad' && object.name === roadName);
  const road = candidates[0];
  if (candidates.length !== 1 || !road.cyclic || road.records.length < 2) {
    throw new Error(`计时练习缺少唯一的原版循环道路 ${roadName}。`);
  }
  const track = objects.find(object => object.kind === 'TrackObject' && object.name === 'track');
  if (!track?.property) throw new Error('计时练习缺少赛道属性。');
  const course = {
    name: 'course', attributes: [],
    children: [{ name: 'road', attributes: [{ name: 'name', value: roadName }], children: [] }],
  };
  const practiceTrack = { ...track, property: { ...track.property,
    children: [...track.property.children.filter(child => child.name !== 'course'), course] } };
  return buildTrackCourseGraph(objects.map(object => object === track ? practiceTrack : object), false);
}
