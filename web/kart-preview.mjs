import { request } from './shared.mjs';

let garage;
const snapshots = new Map();

async function openGarage() {
  const [{ Sw }, { loadLegacyResourceBundle }, { loadGarageShopPreview }] = await Promise.all([
    import('../.runtime/KartSim-main/client/src/generated/library.js'),
    import('../.runtime/KartSim-main/client/src/resources/legacy-adapter.ts'),
    import('../.runtime/KartSim-main/client/src/timeattack/shop-preview-garage.ts'),
  ]);
  const resources = await loadLegacyResourceBundle('p3553');
  const library = await Sw.load(resources.sources, undefined, resources.archiveIndexes);
  return loadGarageShopPreview(library);
}

async function drawCustom(row) {
  const [three, { GLTFLoader }, response] = await Promise.all([
    import('three'), import('three/addons/loaders/GLTFLoader.js'),
    request('/api/kart/glb?' + new URLSearchParams({ kart: row.id, hash: row.contentHash })),
  ]);
  const { scene: body } = await new GLTFLoader().parseAsync(await response.arrayBuffer(), '');
  const scene = new three.Scene();
  const bounds = new three.Box3().setFromObject(body);
  const center = bounds.getCenter(new three.Vector3());
  const scale = bounds.getSize(new three.Vector3()).length() || 1;
  const camera = new three.PerspectiveCamera(32, 2, scale / 100, scale * 10);
  camera.position.copy(center).addScaledVector(new three.Vector3(0.8, 0.55, 1), scale);
  camera.lookAt(center);
  scene.add(body, new three.HemisphereLight(0xffffff, 0x445568, 2));
  const renderer = new three.WebGLRenderer({ alpha: true, antialias: true });
  try {
    renderer.setSize(256, 128);
    renderer.render(scene, camera);
    return renderer.domElement.toDataURL('image/png');
  } finally {
    renderer.dispose();
    renderer.forceContextLoss();
  }
}

export function kartSnapshot(row) {
  const key = row.contentHash ?? row.id;
  if (!snapshots.has(key)) {
    if (snapshots.size >= 100) snapshots.delete(snapshots.keys().next().value);
    const render = async () => {
      if (row.custom) return drawCustom(row);
      garage ??= openGarage().catch(error => { garage = undefined; throw error; });
      const backend = await garage;
      const image = await backend.snapshot({ itemId: row.id, category: 3, internalId: '', size: 'card' }, AbortSignal.timeout(15_000));
      if (!image) throw new Error('原版车库未找到对应的车模。');
      return image.canvas.toDataURL('image/png');
    };
    snapshots.set(key, render().catch(error => { snapshots.delete(key); throw error; }));
  }
  return snapshots.get(key);
}
