import { K6, p2, W1, y9 } from '../.runtime/KartSim-main/client/src/generated/formats.js';
import { qI, xa } from '../.runtime/KartSim-main/client/src/generated/library.js';
import { Color, DirectionalLight, HemisphereLight, Group, PerspectiveCamera, Scene, Vector3, WebGLRenderer }
  from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { request } from './shared.mjs';

const stem = name => name.replaceAll('\\', '/').split('/').at(-1).replace(/\.[a-z0-9]+$/i, '').toLowerCase();
const environment = { request: () => null };

async function describe(kind, id, hash, signal) {
  return (await request('/api/scene/describe?' + new URLSearchParams({ kind, id, hash }), { signal })).json();
}

async function bytes(url, signal) {
  return new Uint8Array(await (await request(url, { signal })).arrayBuffer());
}

function textureSources(description, signal) {
  const textureMap = new Map();
  for (const file of description.textures) if (!textureMap.has(stem(file.path))) textureMap.set(stem(file.path), file);
  const requests = new Map();
  const resolveTexture = state => {
    if (!state?.name) return { status: 'none' };
    const key = stem(state.name);
    const texture = textureMap.get(key.endsWith('@zz') ? key.slice(0, -3) + '@cn' : key) ?? textureMap.get(key);
    if (!texture) return { status: 'missing', stem: state.name };
    return {
      status: 'found',
      entry: {
        virtualPath: texture.path, extension: texture.path.split('.').at(-1),
        bytes() {
          if (!requests.has(texture.url)) requests.set(texture.url, bytes(texture.url, signal));
          return requests.get(texture.url);
        },
      },
    };
  };
  return { textureMap, resolveTexture, environment };
}

export async function trackRendering(configuration, signal) {
  return textureSources(await describe('track', configuration.track, configuration.trackHash, signal), signal);
}

async function loadScene(description, title, signal) {
  if (description.glb) {
    const data = await bytes(description.model, signal);
    const gltf = await new GLTFLoader().parseAsync(data.buffer, '');
    return {
      object: gltf.scene,
      dispose() {
        gltf.scene.traverse(node => {
          node.geometry?.dispose();
          if (node.material) for (const material of [].concat(node.material)) {
            for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
            material.dispose();
          }
        });
      },
    };
  }
  const { textureMap, resolveTexture } = textureSources(description, signal);
  if (description.kart) {
    const base = textureMap.get('0');
    if (!base) throw new Error('该车型缺少 KartSim 车身贴图。');
    const paint = textureMap.get('1') ?? base;
    const [model, body, style] = await Promise.all([
      bytes(description.model, signal).then(xa), bytes(base.url, signal).then(p2), bytes(paint.url, signal).then(p2),
    ]);
    const appearance = { width: body.width, height: body.height, pixels: K6(body.pixels, style.pixels, 0, 0) };
    const rendered = await qI(model, appearance, false, undefined, environment);
    return { ...rendered, update(_time, camera, width, height) { rendered.update(camera, width, height); } };
  }
  const model = y9(await bytes(description.model, signal));
  return W1(model, undefined, title, resolveTexture, { environment, advanceEnvironment: false });
}

export async function openGameScene(canvas, configuration, signal, runtimeTrack) {
  const [trackData, kartData] = await Promise.all([
    runtimeTrack ? null : describe('track', configuration.track, configuration.trackHash, signal),
    describe('vehicle', configuration.kart, configuration.kartHash, signal),
  ]);
  let track;
  let kart;
  let renderer;
  try {
    const results = await Promise.allSettled([
      runtimeTrack ?? loadScene(trackData, configuration.track, signal), loadScene(kartData, 'kart-' + configuration.kart, signal),
    ]);
    if (results[0].status === 'fulfilled') track = results[0].value;
    if (results[1].status === 'fulfilled') kart = results[1].value;
    if (!track || !kart) throw results.find(result => result.status === 'rejected').reason;
    if (signal.aborted) throw new DOMException('已停止加载游戏画面。', 'AbortError');
    renderer = new WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
    const scene = new Scene();
    scene.background = new Color(0xa8c4d6);
    const car = new Group();
    car.add(kart.object);
    let kartDraws = 0;
    car.traverse(object => {
      if (!object.isMesh) return;
      const after = object.onAfterRender;
      object.onAfterRender = function (...args) { after?.apply(this, args); kartDraws += 1; };
    });
    scene.add(track.object, car, new HemisphereLight(0xf4f9ff, 0x748173, 2));
    const light = new DirectionalLight(0xfff4df, 1.15);
    light.position.set(-12, 22, 10);
    scene.add(light);
    const camera = new PerspectiveCamera(62, 16 / 9, .3, 2400);
    const carPosition = new Vector3();
    const forward = new Vector3();
    const cameraAim = new Vector3();
    function resize() {
      const width = Math.max(1, Math.min(1100, canvas.clientWidth));
      const height = Math.max(1, Math.round(width * 9 / 16));
      if (width === resize.width && height === resize.height) return;
      resize.width = width;
      resize.height = height;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    }
    return {
      draw(state) {
        resize();
        carPosition.set(state.position.x, state.position.y, state.position.z);
        forward.set(state.forward.x, 0, state.forward.z).normalize();
        car.position.copy(carPosition);
        car.rotation.y = Math.atan2(-forward.x, -forward.z);
        camera.position.copy(carPosition).addScaledVector(forward, -8);
        camera.position.y += 4.3;
        cameraAim.copy(carPosition).addScaledVector(forward, 7);
        cameraAim.y += .9;
        camera.lookAt(cameraAim);
        camera.updateMatrixWorld();
        track.update?.(10_000 + state.timeMs, camera, resize.width, resize.height);
        kart.update?.(10_000 + state.timeMs, camera, resize.width, resize.height);
        kartDraws = 0;
        renderer.render(scene, camera);
        canvas.dataset.triangles = String(renderer.info.render.triangles);
        canvas.dataset.kartDraws = String(kartDraws);
      },
      dispose() {
        if (!runtimeTrack) track.dispose();
        kart.dispose();
        renderer.dispose();
      },
    };
  } catch (error) {
    if (!runtimeTrack) track?.dispose();
    kart?.dispose();
    renderer?.dispose();
    throw error;
  }
}
