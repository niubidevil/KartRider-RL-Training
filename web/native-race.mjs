import { request } from './shared.mjs';
import { gameLocale, installLanguagePicker, setGameLocale } from '../.runtime/KartSim-main/client/src/i18n/locale.ts';

globalThis.ppkdcLocalRace = true;

async function loadRace(track, kart, missing = new Set(), onHalt = () => {}, onLoading = () => {}) {
  const [{ Sw, Qc }, { loadLegacyResourceBundle }, { registerTrackMetadata },
    { customTrackPath, registerCustomMap }, { ppkdcTrackMapOps }, { timedPracticeRoads }, { findTrackChoice }] = await Promise.all([
    import('../.runtime/KartSim-main/client/src/generated/library.js'),
    import('../.runtime/KartSim-main/client/src/resources/legacy-adapter.ts'),
    import('../.runtime/KartSim-main/client/src/resources/track-overrides.ts'),
    import('../.runtime/KartSim-main/client/src/mapeditor/custom-tracks.ts'),
    import('../.runtime/KartSim-main/client/src/generated/vehicle.js'),
    import('../web-sim/timed-practice.mjs'),
    import('../.runtime/KartSim-main/client/src/resources/track-duplicates.ts'),
  ]);
  if (window.parent === window) installLanguagePicker();
  else document.documentElement.lang = gameLocale();
  await import('../.runtime/KartSim-main/client/src/generated/world.js');
  await import('../.runtime/KartSim-main/client/src/generated/app.js');
  const app = window.__kartRenderQaApp;
  const halt = app.haltRuntime.bind(app);
  app.haltRuntime = (error, time) => {
    halt(error, time);
    onHalt(error);
  };
  app.gameOptions.verticalSync = true;
  onLoading('正在读取地图和车型资源…');
  const sources = await loadLegacyResourceBundle('p3553', undefined, undefined, { async fetcher(input, init) {
    const url = new URL(input, location.origin);
    if (url.origin !== location.origin) throw new Error('原版实机只读取本机控制端资源。');
    const response = await fetch(url, init);
    if (response.status === 404 && url.pathname.startsWith('/p3553/')) {
      missing.add(decodeURIComponent(url.pathname.slice(7)));
    }
    return response;
  } });
  const library = await Sw.load(sources.sources, undefined, sources.archiveIndexes);
  app.assets.install(library, sources);
  if (track.custom) {
    const query = new URLSearchParams({ track: track.id, hash: track.contentHash });
    const summary = await (await request('/api/track/custom?' + query)).json();
    registerCustomMap(library, summary, { async container() {
      const container = await request('/api/track/custom?' + query + '&data=container');
      return new Uint8Array(await container.arrayBuffer());
    } });
  }
  const catalog = await library.timeAttackGarageCatalog();
  const catalogVehicle = kart.custom ? kart.baseVehicle ?? 373 : kart.id;
  const vehicle = catalog.karts.find(item => item.itemId === catalogVehicle);
  if (!vehicle) throw new Error('KartSim 原版车库无法装配 ' + kart.title + '。');
  const equipment = app.userProfile.equipment.itemIds;
  const character = catalog.characters.find(item => item.itemId === equipment[1]);
  if (!character) throw new Error('KartSim 默认角色资源未准备。');
  let mapPath = customTrackPath(track.id);
  if (!track.custom) {
    const query = new URLSearchParams({ track: track.id, hash: track.contentHash });
    const expected = (await (await request('/api/track/native-path?' + query)).json()).path;
    const map = findTrackChoice(await library.timeAttackTrackCatalog(), track.id);
    const sameFile = map?.path.split('/').at(-1).toLowerCase() === expected.split('/').at(-1).toLowerCase();
    mapPath = library.get(expected)?.virtualPath ?? (sameFile ? map.path : undefined);
    if (!mapPath) throw new Error('KartSim 原版资源库缺少赛道模型 ' + expected + '。');
  }
  equipment[3] = vehicle.itemId;
  if (track.practice) {
    const original = await library.trackMetadata(track.id);
    registerTrackMetadata({ ...original, id: track.id, gameType: 'speed', laps: track.laps, choosable: true });
  }
  const buildMap = app.raceBuilder.loadAssetMap.bind(app.raceBuilder);
  app.raceBuilder.loadAssetMap = async (...args) => {
    const decodeModel = ppkdcTrackMapOps.decodeModel;
    if (track.practice) ppkdcTrackMapOps.decodeModel = bytes => {
      const model = decodeModel(bytes);
      const objects = model.root.trackObjects ?? [];
      const name = timedPracticeRoads[track.id];
      const info = objects.find(object => object.kind === 'TrackObject' && object.name === 'track');
      if (info?.property && objects.some(object => object.kind === 'ToRoad' && object.name === name)) {
        info.property = { ...info.property,
          children: [...info.property.children.filter(child => child.name !== 'course'), {
            name: 'course', attributes: [], children: [{ name: 'road', attributes: [{ name: 'name', value: name }], children: [] }],
          }],
        };
      }
      return model;
    };
    try {
      const loaded = await buildMap(...args);
      loaded.data.lapTarget = track.laps;
      return loaded;
    } finally {
      ppkdcTrackMapOps.decodeModel = decodeModel;
    }
  };
  Object.assign(app.timeAttackReadyOptions, { speed: 7, booster: 0, settingSpeed: 7, version: '国服', showGhost: false });
  app.shell.enterReady();
  onLoading('正在初始化比赛画面…');
  const loaded = app.startRace({
    trackId: track.id, mapPath,
    vehiclePath: vehicle.path, vehicleItemId: vehicle.itemId, vehicleSystemKey: vehicle.systemKey,
    characterPath: character.path, characterItemId: character.itemId,
  });
  await loaded;
  await app.presenter.afterNextFrame(() => {});
  if (!app.presenter.currentRaceStage?.ui?.gameplayUi) throw new Error('KartSim 原版计时赛 HUD 未完成加载。');
  if (kart.custom) await mountCustomKart(app, kart);
  // The embedded viewer skips KartSim's normal startup, which dismisses this overlay.
  app.hud.finishLoading();
  return { app, setVolume(level) {
    if (app.audio.context) {
      Qc(app.audio.context, { ...app.gameOptions, bgmEnabled: level > 0, fxEnabled: level > 0, bgmVolume: level, fxVolume: level });
      if (level > 0 && app.audio.context.state === 'suspended') void app.audio.context.resume().catch(() => {});
    }
  } };
}

async function mountCustomKart(app, kart) {
  const [{ HemisphereLight }, { GLTFLoader }, { ie: markRenderRecord }, model] = await Promise.all([
    import('three'), import('three/addons/loaders/GLTFLoader.js'),
    import('../.runtime/KartSim-main/client/src/generated/formats.js'),
    request('/api/kart/glb?' + new URLSearchParams({ kart: kart.id, hash: kart.contentHash })),
  ]);
  const { scene } = await new GLTFLoader().parseAsync(await model.arrayBuffer(), '');
  scene.name = 'ppkdc-custom-kart-' + kart.id;
  scene.traverse(node => {
    if (!node.isMesh && !node.isLine && !node.isPoints && !node.isSprite) return;
    const blended = [].concat(node.material).some(material => material?.transparent);
    markRenderRecord(node, 0, blended);
  });
  app.kartView.importedModel.visible = false;
  app.kartView.modelMount.add(scene);
  app.scene.add(new HemisphereLight(0xffffff, 0x46536b, 2));
  app.session.selection.vehicleItemId = kart.id;
  app.session.vehicleTitle = kart.title;
}

let controller;
window.addEventListener('pagehide', () => controller?.close());

async function play(track, kart, identity, source, callbacks) {
  callbacks.loading?.('正在读取赛道数据…');
  const [response, { createRace, decodeSelectedTrack }, { driveNativeRace }] = await Promise.all([
    request('/api/track/model?' + new URLSearchParams({ track: track.id, hash: identity.trackHash })),
    import('../web-sim/kartsim.mjs'), import('./native-driving.mjs'),
  ]);
  const road = await decodeSelectedTrack(new Uint8Array(await response.arrayBuffer()), track);
  let policy;
  let race;
  const missing = new Set();
  try {
    if (source.model) {
      callbacks.loading?.('正在读取模型封存…');
      const { loadPolicy } = await import('../web-sim/browser-policy.mjs');
      policy = await loadPolicy('/api/runs/' + encodeURIComponent(source.model), track.id, kart.id, identity, source.generation);
    }
    const settings = policy?.metadata.settings ?? {
      ...source.record?.configuration, startBoost: source.record?.configuration.startBoost === true,
      nitroInventory: source.record?.configuration.nitroInventory === true,
    };
    const protocol = source.record?.raceProtocol?.definition ?? policy?.metadata.raceProtocol?.definition;
    let vehicleData = kart.custom ? { spec: kart.physics, visual: kart.visual, dimensions: kart.dimensions } : undefined;
    if (protocol) {
      const query = new URLSearchParams({ kart: kart.id, hash: identity.kartHash, physics: protocol.physics });
      vehicleData = await (await request('/api/kart/profile?' + query)).json();
      if (vehicleData.profileHash !== protocol.vehicleProfileHash) throw new Error('车型物理与记录所用配置不一致。');
    }
    race = await createRace(road, kart.id, { ...settings, physics: protocol?.physics, vehicleData });
    callbacks.loading?.('正在载入比赛引擎…');
    const { app, setVolume } = await loadRace(track, kart, missing, callbacks.fail, callbacks.loading);
    callbacks.ready?.(road);
    controller = driveNativeRace(app, race, settings, { ...callbacks, record: source.record, policy, setVolume,
      finish: result => callbacks.finish({ ...result, settings: { engineGrade: race.engineGrade,
        startBoost: race.startBoost, nitroInventory: race.nitroInventory }, ticksPerAction: policy?.metadata.ticksPerAction,
        raceProtocol: policy?.metadata.raceProtocol,
      }),
    });
    return controller;
  } catch (error) {
    race?.dispose();
    await policy?.release();
    if (missing.size) {
      const files = [...missing];
      throw Object.assign(new Error('KartSim 原版比赛缺少本机资源 · ' + files.join('、'), { cause: error }), { files });
    }
    throw error;
  }
}

window.ppkdcNativeRace = { loadRace, play, gameLocale, setGameLocale };
