function routesFrom(road, start, stopAt) {
  const distances = new Map([[start, 0]]);
  const queue = [start];
  for (let i = 0; i < queue.length; ++i) {
    const index = queue[i];
    const current = road.sections[index];
    const distance = Math.fround(distances.get(index) + current.length);
    for (const { section } of current.outgoing) {
      if (section === stopAt || section === road.firstSection || distances.get(section) <= distance) continue;
      distances.set(section, distance);
      queue.push(section);
    }
  }
  return distances;
}

export function practiceStart(road, request) {
  if (!['mid', 'focus', 'drill'].includes(request?.kind) || !Number.isSafeInteger(request.seed) || request.seed < 0 ||
      (request.flying !== undefined && (request.flying !== true || request.kind !== 'drill')) ||
      (request.section !== undefined && !Number.isInteger(request.section))) throw new RangeError('练习起点参数无效。');
  const route = routesFrom(road, road.firstSection);
  const candidates = [...route.keys()].filter(index => {
    const section = road.sections[index];
    return index !== road.firstSection && index !== road.lastSection && !section.surface && section.frames.length >= 2 &&
      section.length >= 6 && section.outgoing.length > 0;
  }).sort((a, b) => a - b);
  const section = request.section ?? candidates[request.seed % candidates.length];
  if (!candidates.includes(section)) throw new RangeError('该赛段没有可用的练习起点。');
  return { kind: request.kind, section, seed: request.seed, completedDistance: route.get(section),
    ...(request.flying ? { flying: true } : {}) };
}

export function courseShortcuts(road) {
  const shortcuts = new Map();
  for (const [index, section] of road.sections.entries()) {
    if (section.outgoing.length < 2) continue;
    const branches = section.outgoing.map(edge => ({ to: edge.section, distances: routesFrom(road, edge.section, index) }));
    const candidates = [...branches[0].distances.keys()].filter(node => branches.every(branch => branch.distances.has(node)));
    const rejoin = candidates.map(node => [node, branches.reduce((sum, branch) => sum + branch.distances.get(node), 0)])
      .sort((a, b) => a[1] - b[1])[0]?.[0];
    if (rejoin === undefined) continue;
    const lengths = branches.map(branch => ({ to: branch.to, distance: branch.distances.get(rejoin) }))
      .sort((a, b) => a.distance - b.distance);
    if (lengths[1].distance - lengths[0].distance >= 1) shortcuts.set(index, lengths[0].to);
  }
  return shortcuts;
}

export function claimShortcut(shortcuts, credited, before, next) {
  if (before.lap < 1 || next.lap !== before.lap || next.distance <= before.distance ||
      shortcuts.get(before.section) !== next.section) return false;
  const key = before.lap + ':' + before.section;
  if (credited.has(key)) return false;
  credited.add(key);
  return true;
}
