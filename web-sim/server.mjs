import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rename, rmdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { createServer } from '../.runtime/KartSim-main/client/node_modules/vite/dist/node/index.js';
import { sameModelId, trainingJobs, validRunName } from './jobs.mjs';
import { modelHistory } from './model-history.mjs';
import { driverUpdates } from './driver-updates.mjs';
import { bestOfficial, taskMonitor } from './task-monitor.mjs';
import { recordFrameMs } from './recording-format.mjs';
import { championsByProtocol, pairedRanking, rankedChampion, slowerSections, summarizeRaces } from './qualification.mjs';
import { inspectEnvironment } from './doctor.mjs';
import { configureTrainingPython, createEnvironmentSetup, projectPython } from './environment-setup.mjs';
import { launcherIdentity } from './launcher-identity.mjs';
import { createTuner } from './tuning.mjs';
import { trainingFleet } from './fleet.mjs';
import { defaultSelection, raceCatalog, requireTrack, sameSelection, selectionOf, trackById, vehicleAvailability, vehicleById } from './race-catalog.mjs';
import { hashValue, registry, resourceFile, trackIdentity, vehicleIdentity } from './resource-state.mjs';
import { buildStandings } from './race-standings.mjs';
import { register as registerTypescript } from '../.runtime/KartSim-main/client/node_modules/tsx/dist/esm/api/index.mjs';
import { prepareTrackRuntime } from './prepare-track-runtime.mjs';
import { gameFiles } from './serve-game-files.mjs';
import { publishedFile, publishedState } from './publication.mjs';
import { validatePolicyBundle } from './protocol.mjs';
import { gameRevision, gameRoot, listGameVersions, registerGameImports, requestedGameVersion,
  requestedRevision, isGameVersionReady, resolveGameImport, validRevision } from './game-version.mjs';

if (!isGameVersionReady()) throw new Error('所选 KartSim 游戏版本尚未准备好，请启动环境准备页。');
await prepareTrackRuntime();
registerGameImports();
await import(pathToFileURL(join(gameRoot, 'client/src/physics/node-raw-test-hook.mjs')).href);
registerTypescript();
const { archiveReader } = await import('./archive-files.mjs');
import { raceRecords } from './race-records.mjs';
const resources = await import('./manage-resources.mjs');
const { loadVehicleProfile } = await import('./vehicle-profile.mjs');
const { verifyRaceImport } = await import('./record-import.mjs');

const root = fileURLToPath(new URL('../', import.meta.url));
const mirror = join(gameRoot, 'mirror');
const serveGameFile = await gameFiles(mirror);
const sourceIndex = await readFile(join(gameRoot, 'client', 'index.html'), 'utf8');
const nativeStyles = /href="(\/assets\/[^"/]+\.css)"/.exec(sourceIndex)?.[1];
process.env.PPKDC_GAME_ROOT = gameRoot;
process.env.PPKDC_GAME_REVISION = gameRevision;
const runs = process.env.PPKDC_RUNS_DIR ?? join(root, 'runs');
const python = process.env.PPKDC_PYTHON ?? projectPython(root);
const port = Number(process.env.PPKDC_PORT ?? '8790');
const identity = launcherIdentity(root, 'dashboard');
const environmentSetup = createEnvironmentSetup(root);
const archive = 'track_village_R01.rho';
const runtimeDist = join(root, 'web-sim', 'node_modules', 'onnxruntime-web', 'dist');
const archiveIndex = JSON.parse(inflateSync(await readFile(join(mirror, '__p3553', 'archive-index'))));
const trackIndex = archiveIndex.rho.find(entry => entry.name === archive);
const trackFile = join(mirror, 'p3553', archive);
const stateDir = process.env.PPKDC_STATE_DIR ?? join(root, '.runtime', 'jobs');
const personalFile = join(stateDir, 'preferences', 'personal-times.json');
const jobs = trainingJobs(root, python, stateDir, runs, {
  canAdvance: () => !exporting && !managingAssets && !held() && !removingModels && environment?.readiness.ready,
  cudaReady: () => environment?.compute.cuda,
});
const records = raceRecords(runs, join(runs, '_imported-records'), {
  owner: jobs.owner, legacy: jobs.legacy, backup: join(stateDir, 'legacy-game-records'),
});
const migrationHold = join(root, '.runtime', 'migration-hold');
let exporting = false;
let managingAssets = false;
const diagnosticRuns = new Set();
const held = () => existsSync(migrationHold);
const fleet = trainingFleet(root, {
  token: process.env.PPKDC_ENABLE_LAN_WORKERS === '1' ? process.env.PPKDC_WORKER_TOKEN : undefined,
  bind: process.env.PPKDC_WORKER_BIND ?? '127.0.0.1',
  port: Number(process.env.PPKDC_WORKER_PORT ?? '8794'),
  canClaim: () => !exporting && !held(),
});
const remoteJobs = () => fleet.configured ? fleet.list() : [];
const tuner = createTuner(process.env.PPKDC_TUNING_DIR ?? join(root, '.runtime', 'tuning'), jobs);
const migrations = join(root, '.runtime', 'migrations');
const execute = promisify(execFile);
let removingModels = 0;
const drivers = driverUpdates(runs, async directory => {
  try {
    await execute(python, [join(root, 'training', 'rebuild_driver.py'), directory], {
      cwd: root, windowsHide: true, timeout: 90_000, maxBuffer: 64 * 1024,
    });
  } catch (error) {
    throw new Error(error.stderr?.trim().split(/\r?\n/).at(-1) || error.message);
  }
});
let environment;
let environmentCheck;
let environmentRevision = 0;
function checkEnvironment(refresh = false) {
  if (environmentCheck) return environmentCheck;
  if (environment && !refresh) return Promise.resolve(environment);
  environmentCheck = (async () => {
    let revision, report;
    do {
      revision = environmentRevision;
      report = await inspectEnvironment(root, python, port);
    } while (revision !== environmentRevision);
    environment = report;
    return report;
  })().finally(() => { environmentCheck = undefined; });
  return environmentCheck;
}
void checkEnvironment().catch(error => console.warn('环境检测失败', error.message));
const evaluationCache = new Map();
const personal = JSON.parse(await readFile(personalFile, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return '{}';
  throw error;
}));
let writingPersonal = Promise.resolve();

function savePersonal(track, ms) {
  const change = writingPersonal.then(async () => {
    if (exporting) throw Object.assign(new Error('正在建立迁移快照。'), { statusCode: 409 });
    const updated = { ...personal };
    if (ms === null) delete updated[track];
    else updated[track] = ms;
    await mkdir(join(stateDir, 'preferences'), { recursive: true });
    const temporary = personalFile + '.tmp';
    await writeFile(temporary, JSON.stringify(updated), 'utf8');
    await rename(temporary, personalFile);
    if (ms === null) delete personal[track];
    else personal[track] = ms;
    return updated;
  });
  writingPersonal = change.catch(() => {});
  return change;
}

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function sendFile(response, path, contentType) {
  const { size } = await stat(path);
  response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': size });
  const stream = createReadStream(path);
  stream.on('error', error => response.destroy(error));
  stream.pipe(response);
}

async function readBytes(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > limit) throw Object.assign(new Error('文件或训练参数超出大小限制。'), { statusCode: 413 });
    chunks.push(part);
  }
  return Buffer.concat(chunks, size);
}

async function readJson(request, limit = 4096) {
  if (request.headers['content-type'] !== 'application/json') throw new TypeError('请求必须使用 JSON。');
  return JSON.parse((await readBytes(request, limit)).toString('utf8'));
}

async function migrate(...args) {
  try {
    const { stdout } = await execute(python, [join(root, 'tools', 'migrate.py'), ...args], {
      windowsHide: true, timeout: 180_000, maxBuffer: 64 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const message = error.stderr?.trim().split('\n').at(-1);
    throw new Error(message ?? error.message);
  }
}

async function modelTool(...args) {
  try {
    const { stdout } = await execute(python, [join(root, 'training', 'model_transfer.py'), ...args], {
      windowsHide: true, timeout: 90_000, maxBuffer: 64 * 1024,
    });
    return stdout.trim() ? JSON.parse(stdout) : undefined;
  } catch (error) {
    const detail = error.stderr?.trim().split(/\r?\n/).at(-1) ?? error.message;
    throw Object.assign(new Error('无法处理模型包 · ' + detail), { statusCode: 422 });
  }
}

async function exportModel(name, which) {
  if (which !== null && which !== 'best' && which !== 'last') throw new TypeError('请选择最佳或最后模型。');
  const run = join(runs, name);
  const publication = publishedState(run);
  const best = which === 'best' ? bestOfficial(run, publication) :
    which === null && jobs.savedFastestMode(name) ? publication?.fastest : null;
  if (which === 'best' && !best) throw Object.assign(new Error('这项任务尚无正式完赛的模型封存。'), { statusCode: 404 });
  let checkpoint = join(run, 'checkpoint.zip');
  if (best) checkpoint = publishedFile(run, 'checkpoint.zip', publication, best.generation);
  else if (!existsSync(checkpoint) && publication) checkpoint = publishedFile(run, 'checkpoint.zip', publication);
  await access(checkpoint);
  const directory = await mkdtemp(join(root, '.runtime', 'model-export-'));
  const file = join(directory, 'model.zip');
  try {
    const expected = best?.generation === 'legacy' && Number.isSafeInteger(best.steps) ? ['--expected-steps', String(best.steps)] : [];
    await modelTool('export', checkpoint, file, ...expected);
    return await readFile(file);
  } finally {
    await rm(file, { force: true });
    await rmdir(directory);
  }
}

async function receiveModel(request) {
  if (request.headers['content-type'] !== 'application/zip') throw new TypeError('请选择可续训的 ZIP 模型包。');
  const maxBytes = 48 * 1024 ** 2;
  const length = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(length) || length < 1 || length > maxBytes) throw new TypeError('模型包大小无效。');
  await mkdir(runs, { recursive: true });
  const scratch = await mkdtemp(join(runs, '_model-import-'));
  const input = join(scratch, 'checkpoint.zip');
  let current = scratch;
  let registered = false;
  try {
    let bytes = 0;
    await pipeline(request, new Transform({
      transform(chunk, _, callback) {
        bytes += chunk.length;
        callback(bytes > length ? new Error('模型包长度超出声明。') : null, chunk);
      },
    }), createWriteStream(input, { flags: 'wx' }));
    if (bytes !== length) throw new TypeError('模型包尚未传输完整。');
    const metadata = await modelTool('inspect', input, join(scratch, 'policy.zip'));
    if (exporting) throw Object.assign(new Error('正在建立迁移快照。'), { statusCode: 409 });
    const name = 'model-' + randomUUID();
    await rename(scratch, join(runs, name));
    current = join(runs, name);
    const result = jobs.registerImport(name, metadata);
    registered = true;
    return result;
  } finally {
    if (!registered) {
      await Promise.all(['checkpoint.zip', 'policy.zip', 'policy.json', 'policy.onnx'].map(file => rm(join(current, file), { force: true })));
      await rmdir(current);
    }
  }
}

async function receivePackage(request, restore) {
  const length = Number(request.headers['content-length']);
  const max = 8 * 1024 ** 3;
  if (!Number.isSafeInteger(length) || length < 1 || length > max) throw new TypeError('迁移包大小无效。');
  await mkdir(migrations, { recursive: true });
  const scratch = await mkdtemp(join(migrations, 'verify-'));
  const path = join(scratch, 'incoming.zip');
  let received = 0;
  try {
    await pipeline(request, new Transform({
      transform(chunk, _, callback) {
        received += chunk.length;
        callback(received > length ? new Error('迁移包长度超出声明。') : null, chunk);
      },
    }), createWriteStream(path, { flags: 'wx' }));
    if (received !== length) throw new Error('迁移包未完整上传。');
    return restore ? await migrate('restore', path, join(root, '.runtime', 'restored', 'ppkdc-' + Date.now()))
      : await migrate('verify', path);
  } finally {
    await rm(path, { force: true });
    await rmdir(scratch);
  }
}

async function listRuns() {
    const entries = await readdir(runs, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const saved = await Promise.all(entries.filter(entry => entry.isDirectory() && validRunName(entry.name)).map(async ({ name }) => {
    try {
      const directory = join(runs, name);
      const publication = publishedState(directory);
      const file = publishedFile(directory, 'evaluation.json', publication);
      const [record, hasPolicy] = await Promise.all([
        stat(file), access(publishedFile(directory, 'policy.json', publication)).then(() => true, () => false),
      ]);
      const signature = [publication?.latest, record.mtimeMs, record.size, hasPolicy].join(':');
      const cached = evaluationCache.get(name);
      if (cached?.signature === signature) return cached.summary;
      const report = JSON.parse(await readFile(file, 'utf8'));
      const stripTrace = ({ trajectory, segments, ...result }) => result;
      const qualifiedReport = source => ({
        evaluationPlan: source.evaluationPlan, raceProtocol: source.raceProtocol, policyProtocol: source.policyProtocol,
        evaluationProtocol: source.evaluationProtocol, publishedAt: source.publishedAt, generation: source.generation,
      });
      let stable;
      const championGeneration = publication?.champion?.generation;
      if (championGeneration && championGeneration !== publication.latest) {
        const championFile = publishedFile(directory, 'evaluation.json', publication, championGeneration);
        const champion = JSON.parse(await readFile(championFile, 'utf8'));
        stable = { name, steps: champion.steps, config: champion.config, ...qualifiedReport(champion),
          baseline: champion.baseline.map(stripTrace), candidate: champion.candidate.map(stripTrace) };
      }
      const summary = {
        name, steps: report.steps, config: report.config, hasPolicy, protocol: report.protocol, publication,
        baselineSummary: summarizeRaces(report.baseline), candidateSummary: summarizeRaces(report.candidate),
        slowerSections: slowerSections(report.baseline, report.candidate),
        baseline: report.baseline.map(stripTrace), candidate: report.candidate.map(stripTrace),
        ...(report.evaluationPlan ? qualifiedReport(report) : {}),
        ...(report.standard ? {
          standard: { candidate: stripTrace(report.standard.candidate),
            ...(report.standard.baseline ? { baseline: stripTrace(report.standard.baseline) } : {}) },
          ...(report.debug ? { debug: { candidate: report.debug.candidate.map(stripTrace), baseline: report.debug.baseline.map(stripTrace) } } : {}),
        } : {}),
        ...(report.courseReview ? { courseReview: report.courseReview } : {}),
        ...(stable ? { stable } : {}),
      };
      evaluationCache.set(name, { signature, summary });
      return summary;
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }));
  const present = new Set(saved.filter(Boolean).map(run => run.name));
  for (const name of evaluationCache.keys()) {
    if (!present.has(name)) evaluationCache.delete(name);
  }
  const summaries = await Promise.all(saved.filter(Boolean).map(async summary => ({
    ...summary, hasKeys: await records.hasEvaluationKeys(summary.name, summary.candidate),
  })));
  return summaries.sort((left, right) => right.name.localeCompare(left.name));
}

const app = await createServer({
  root,
  configFile: false,
  cacheDir: join(stateDir, 'vite', gameRevision),
  optimizeDeps: { entries: ['web/index.html', 'web/native-race.html'] },
  resolve: { alias: [
    { find: /^three$/, replacement: join(gameRoot, 'client', 'node_modules', 'three', 'build', 'three.module.js') },
    { find: 'three/addons', replacement: join(gameRoot, 'client', 'node_modules', 'three', 'examples', 'jsm') },
  ] },
  server: {
    host: '127.0.0.1',
    port,
    strictPort: true,
    cors: false,
    hmr: false,
    watch: { ignored: ['**/.runtime/**', '**/runs/**', '**/参考资料/**'] },
    fs: { deny: ['.env*', '*.{crt,pem}', '**/.git/**', '**/参考资料/**', '**/runs/**', '**/.runtime/test-fixtures/**'] },
  },
  plugins: [{
    name: 'ppkdc-selected-game-version',
    enforce: 'pre',
    resolveId(source) { return resolveGameImport(source)?.replaceAll('\\', '/'); },
    transform(source, id) {
      // The local viewer prepares an offline race explicitly. Ordinary KartSim startup
      // retains its own resource picker and account screens.
      if (id.replaceAll('\\', '/').endsWith('/client/src/app/application-construction.ts')) {
        if (!source.includes('owner.loadVersionedResources();')) throw new Error('该 KartSim 版本的原版比赛启动流程需要适配。');
        return source.replace('owner.loadVersionedResources();',
          'if (!globalThis.ppkdcLocalRace) owner.loadVersionedResources();');
      }
      if (id.replaceAll('\\', '/').endsWith('/client/src/generated/app.js')) {
        return source.replace('ZD.mountGhostMenu();', 'if (!globalThis.ppkdcLocalRace) ZD.mountGhostMenu();')
          .replace('If0(() => ZD.canReloadForUpdate());', 'if (!globalThis.ppkdcLocalRace) If0(() => ZD.canReloadForUpdate());');
      }
    },
    transformIndexHtml: { order: 'pre', handler(_html, context) {
      const tags = [{ tag: 'meta', attrs: { name: 'ppkdc-game-revision', content: gameRevision }, injectTo: 'head-prepend' }];
      if (context.path === '/web/native-race.html' && nativeStyles) {
        tags.push({ tag: 'link', attrs: { rel: 'stylesheet', href: nativeStyles }, injectTo: 'head' });
      }
      return tags;
    } },
  }, {
    name: 'ppkdc-local-training',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        const path = url.pathname;
        if (/^\/(?:p3553|__p3553|assets|ui|classic-hud)\//.test(path)) {
          try {
            const relativePath = decodeURIComponent(path.slice(1));
            if (relativePath.includes('\\') || relativePath.split('/').some(part => part === '..' || part === '.')) {
              return response.writeHead(400).end();
            }
            return await serveGameFile(request, response, relativePath);
          }
          catch { return response.writeHead(400).end(); }
        }
        if (!path.startsWith('/api/')) return next();
        try {
          const pageRevision = request.headers['x-ppkdc-game-revision'];
          if (pageRevision && pageRevision !== gameRevision) {
            return reply(response, 409, { error: '游戏端版本已切换，请刷新控制台。' });
          }
          if (request.method === 'GET' && path === '/api/download-list') {
            return await sendFile(response, join(root, 'tools', 'downloads.json'), 'application/json');
          }
          if (request.method === 'GET' && path === '/api/vehicle-settings') {
            return reply(response, 200, { disabledVehicleIds: [], version: gameRevision, updatedAt: 0 });
          }
          if (request.method === 'GET' && path === '/api/catalog') return reply(response, 200, raceCatalog());
          if (request.method === 'GET' && path === '/api/kart/profile') {
            return reply(response, 200, await loadVehicleProfile(Number(url.searchParams.get('kart')),
              { expectedHash: url.searchParams.get('hash'), physics: url.searchParams.get('physics') ?? undefined }));
          }
          if (request.method === 'GET' && path === '/api/resources') {
            return reply(response, 200, await resources.listManagedResources(url.searchParams.get('type')));
          }
          if (request.method === 'GET' && path === '/api/kart/glb') {
            const kart = vehicleById(Number(url.searchParams.get('kart')));
            if (!kart?.custom || vehicleAvailability(kart)) return reply(response, 404, { error: '自定义车模缺失或校验不符。' });
            const expected = url.searchParams.get('hash');
            const data = await readFile(resourceFile('vehicles', String(kart.id), 'model.glb'));
            if ((expected && expected !== vehicleIdentity(kart)) || (kart.fileHash && hashValue(data) !== kart.fileHash)) {
              return reply(response, 409, { error: '自定义车模已变化，请重新选择该局。' });
            }
            response.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
            return response.end(data);
          }
          if (request.method === 'GET' && path === '/api/track/custom') {
            const track = requireTrack(url.searchParams.get('track'));
            if (!track.custom) return reply(response, 404, { error: '该赛道不是自定义地图。' });
            if (url.searchParams.get('hash') !== trackIdentity(track)) {
              return reply(response, 409, { error: '自定义赛道已变化，请重新选择。' });
            }
            if (url.searchParams.get('data') === 'container') {
              const bytes = await readFile(resourceFile('tracks', track.id, 'track.rho'));
              if (track.fileHash && hashValue(bytes) !== track.fileHash) {
                return reply(response, 409, { error: '自定义赛道已变化，请重新选择。' });
              }
              response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
                'Cache-Control': 'no-store' });
              return response.end(bytes);
            }
            const files = track.files ?? (await archiveReader(track.archive)).files.map(row => ({ path: row.path, size: row.size ?? 0 }));
            return reply(response, 200, { id: track.id.slice('custom_'.length), name: track.title, author: '',
              theme: track.theme ?? 'village', laps: track.laps, difficulty: track.difficulty ?? 2,
              roadExtent: track.roadExtent, sha256: track.fileHash ?? track.contentHash, size: track.bytes,
              items: 0, updatedAt: 0, files, source: 'server' });
          }
          if (request.method === 'GET' && path === '/api/track/native-path') {
            const track = requireTrack(url.searchParams.get('track'));
            if (url.searchParams.get('hash') !== trackIdentity(track)) {
              return reply(response, 409, { error: '赛道资源已变化，请重新选择。' });
            }
            const folder = /^track_(.+)\.rho$/i.exec(track.archive)?.[1] ?? track.folder;
            return reply(response, 200, { path: track.path.includes('/') ? track.path : `track_/${folder}/${track.path}` });
          }
          if (request.method === 'GET' && path === '/api/game-versions') return reply(response, 200, {
            active: gameRevision, requested: requestedRevision(), versions: listGameVersions(),
          });
          if (request.method === 'GET' && path === '/api/records/retention') {
            return reply(response, 200, await records.retention());
          }
          if (request.method === 'GET' && path === '/api/records') {
            const page = Number(url.searchParams.get('offset') ?? 0);
            if (!Number.isSafeInteger(page) || page < 0) throw new TypeError('记录分页无效。');
            const run = url.searchParams.get('run');
            const model = url.searchParams.get('model');
            const standalone = url.searchParams.get('standalone') === '1';
            const rows = (await records.ranked()).filter(row => (!run || row.run === run) &&
              (!model || row.modelId === model) && (!standalone || row.modelId === null));
            return reply(response, 200, { rows: rows.slice(page, page + 100), total: rows.length,
              next: page + 100 < rows.length ? page + 100 : null });
          }
          if (request.method === 'GET' && path.startsWith('/api/records/')) {
            const [id, suffix, extra] = path.slice('/api/records/'.length).split('/');
            if (extra !== undefined || (suffix !== undefined && suffix !== 'techniques')) {
              return reply(response, 404, { error: '找不到该局记录。' });
            }
            const record = await records.record(id);
            if (!record) return reply(response, 404, { error: '找不到该局记录。' });
            if (suffix === 'techniques') {
              const { analyzeReplay } = await import('./replay-techniques.mjs');
              const csv = url.searchParams.get('format') === 'csv';
              const analysis = await analyzeReplay(record, { csv, cancelled: () => response.destroyed });
              if (response.destroyed) return;
              if (!csv) return reply(response, 200, analysis);
              response.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': 'attachment; filename="ppkdc-driving-telemetry.csv"', 'Cache-Control': 'no-store' });
              return response.end(analysis);
            }
            return reply(response, 200, record);
          }
          const history = /^\/api\/models\/([^/]+)\/history$/.exec(path);
          if (request.method === 'GET' && path === '/api/model-history') {
            const games = await records.ranked();
            const collected = await Promise.all(jobs.catalog().map(async model => ({ id: model.id, label: model.label,
              history: await modelHistory(runs, model, games.filter(row => row.modelId === model.id)),
            })));
            return reply(response, 200, collected);
          }
          if (request.method === 'GET' && history) {
            const model = jobs.catalog().find(item => item.id === history[1]);
            if (!model) return reply(response, 404, { error: '找不到该模型。' });
            const games = (await records.ranked()).filter(row => row.modelId === model.id);
            return reply(response, 200, { id: model.id, label: model.label, history: await modelHistory(runs, model, games) });
          }
          if (request.method === 'GET' && path.startsWith('/api/models/')) {
            const name = path.slice('/api/models/'.length);
            if (!validRunName(name)) throw new TypeError('模型任务编号无效。');
            const which = url.searchParams.get('which');
            const model = await exportModel(name, which);
            const filename = which ? name + '-' + which + '-model.zip' : name + '-model.zip';
            response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': model.length,
              'Content-Disposition': 'attachment; filename=' + filename });
            return response.end(model);
          }
          if (request.method === 'GET' && path === '/api/personal-records') return reply(response, 200, personal);
          if (request.method === 'GET' && ['/api/track/model', '/api/track/photo'].includes(path)) {
            const photo = path.endsWith('/photo');
            const id = url.searchParams.get('track') ?? defaultSelection.track;
            const resourcePhoto = photo && url.searchParams.get('resource') === '1';
            const track = resourcePhoto ? trackById(id) : requireTrack(id);
            if (!track) return reply(response, 404, { error: '未登记的赛道。' });
            const file = photo ? track.thumb : track.path;
            if (!file) return reply(response, 404, { error: '该赛道没有缩略图。' });
            const expected = url.searchParams.get('hash');
            const hash = trackIdentity(track);
            if (expected && expected !== hash) return reply(response, 409, { error: '赛道资源已变化，请重新选择。' });
            const reader = await archiveReader(track.archive, [file]);
            const data = await reader.read(file);
            if (track.custom && hash !== trackIdentity(requireTrack(track.id))) {
              return reply(response, 409, { error: '自定义赛道已变化，请重新选择。' });
            }
            response.writeHead(200, {
              'Content-Type': photo ? 'image/png' : 'application/octet-stream', 'Content-Length': data.length,
              'Cache-Control': 'no-cache',
            });
            return response.end(data);
          }
          if (request.method === 'GET' && path === '/api/track/index') return reply(response, 200, trackIndex);
          if (request.method === 'GET' && path === '/api/track/container') {
            return await sendFile(response, trackFile, 'application/octet-stream');
          }
          const policy = /^\/api\/runs\/([a-z0-9][a-z0-9_-]{0,100})\/((?:policy|evaluation)\.(?:onnx|json|zip)|keys\.json)$/i.exec(path);
          if (request.method === 'GET' && policy) {
            if (policy[2].toLowerCase() === 'keys.json') return reply(response, 200, await records.evaluationKeys(policy[1]));
            const directory = join(runs, policy[1]);
            const publication = publishedState(directory);
            const selected = url.searchParams.get('generation') ?? publication?.latest ?? 'legacy';
            const file = publishedFile(directory, policy[2], publication, selected);
            response.setHeader('X-PPKDC-Publication', selected);
            if (policy[2] === 'policy.json') {
              const metadata = JSON.parse(await readFile(file, 'utf8'));
              validatePolicyBundle(metadata);
              return reply(response, 200, metadata);
            }
            return await sendFile(response, file,
              policy[2].endsWith('.json') ? 'application/json' : policy[2].endsWith('.zip') ? 'application/zip' : 'application/octet-stream');
          }
          const jobLog = /^\/api\/training\/([a-z0-9][a-z0-9_-]{0,100})\/log$/i.exec(path);
          if (request.method === 'GET' && jobLog) {
            const file = jobs.log(jobLog[1]);
            if (!file) return reply(response, 404, { error: '该任务暂无本机日志。' });
            return await sendFile(response, file, 'text/plain; charset=utf-8');
          }
          const wasm = /^\/api\/ort\/(ort-wasm-simd-threaded\.(mjs|wasm))$/.exec(path);
          if (request.method === 'GET' && wasm) {
            return await sendFile(response, join(runtimeDist, wasm[1]),
              wasm[2] === 'mjs' ? 'text/javascript' : 'application/wasm');
          }
          if (request.method === 'GET' && path === '/api/status') {
            const selected = selectionOf({
              track: url.searchParams.get('track') ?? undefined,
              kart: url.searchParams.has('kart') ? Number(url.searchParams.get('kart')) : undefined,
            });
            selected.gameRevision = gameRevision;
            const allRuns = await listRuns();
            const omitted = await records.removedIds();
            const localJobs = jobs.list(omitted);
            const allJobs = [...localJobs, ...remoteJobs()].sort((a, b) => b.name.localeCompare(a.name));
            const saved = allRuns.filter(run => sameSelection(run.config, selected));
            const paired = pairedRanking(saved);
            const ranked = await records.ranked();
            const standings = buildStandings([], allJobs.map(job => ({ ...job, bestEpisode: null })), gameRevision,
              ranked.map(row => ({ ...row, timeMs: row.durationMs, stage: row.modelId ? 'evaluation' : row.stage })));
            const models = jobs.catalog(localJobs).map(model => ({ id: model.id, label: model.label,
              exportRun: model.members.find(item => item.recoverable)?.name,
              active: model.members.some(item => item.queued || item.slotOccupied),
              selections: model.members.map(item => ({ name: item.name, track: item.track, kart: item.kart,
                gameRevision: item.gameRevision, trackHash: item.trackHash, kartHash: item.kartHash, laps: item.laps,
                raceMode: item.raceMode, liveGeneration: item.liveGeneration ?? null, status: item.status, settings: item.settings,
                hasPolicy: item.hasPolicy, recoverable: item.recoverable, automatic: item.automatic, stopReason: item.stopReason,
                fastest: item.fastest })),
            }));
            await Promise.all(standings.bestRaces.map(async race => {
              if (race.recordId && !await records.replayable(race.recordId)) delete race.recordId;
            }));
            const byName = new Map(localJobs.map(job => [job.name, job]));
            const archive = new Map(allRuns.map(({ name, config, hasPolicy, candidate, baseline, publication, courseReview }) => {
              const local = byName.get(name);
              const monitor = local?.monitor ?? { ...taskMonitor(join(runs, name), publication, omitted),
                stage: config.parent || config.derivedFrom ? 2 : 1,
                finishAware: config.policyProtocol?.definition?.observation?.includes('finish-distance') ?? null,
                pace: { elapsedSeconds: config.updateSeconds, drivenHours: Number.isFinite(config.metrics?.physicalSteps)
                  ? config.metrics.physicalSteps * recordFrameMs / 3_600_000 : null } };
              return [name, { name, ...config, monitor, hasPolicy, publication, courseReview,
                evaluationCount: candidate.length, baselineCount: baseline.length }];
            }));
            for (const model of jobs.models()) {
              const entry = archive.get(model.name) ?? { monitor: byName.get(model.name)?.monitor ??
                taskMonitor(join(runs, model.name), undefined, omitted) };
              archive.set(model.name, { ...entry, ...model });
            }
            return reply(response, 200, {
              jobs: allJobs, models, activeGameRevision: gameRevision, ...standings, recordRevision: records.revision(),
              archiveRuns: [...archive.values()],
              runs: saved.map(run => ({ ...run, qualification: paired.decisions.get(run.name) })),
              champion: rankedChampion(saved, paired), champions: championsByProtocol(saved, paired),
              workers: fleet.configured ? fleet.workers() : [], remoteEnabled: fleet.configured,
              migrationHeld: held(), scheduler: jobs.scheduler(localJobs),
              driverUpdates: drivers.status(models.flatMap(model => model.selections)),
              readiness: environment?.readiness ?? { ready: null, missing: [], checkedAt: null },
              host: { cpus: availableParallelism(), freeBytes: freemem(), memoryBytes: totalmem(), compute: environment?.compute },
            });
          }
          if (request.method === 'GET' && path === '/api/environment') {
            const report = await checkEnvironment(true);
            return reply(response, 200, { ...report, checks: [...report.checks,
              { name: 'LLM 调参', ready: null, detail: '该功能尚未开发完毕。' }] });
          }
          if (request.method === 'GET' && path === '/api/launcher') return reply(response, 200, identity);
          if (request.method === 'GET' && path === '/api/environment/configure') {
            return reply(response, 200, { repair: environmentSetup.status });
          }
          if (request.method === 'GET' && path === '/api/tuning') return reply(response, 200, tuner.status());
          if (request.method === 'GET' && path === '/api/live/client') {
            try {
              const { stdout } = await execute(python, [join(root, 'tools', 'find-kart-window.py')], {
                windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024,
              });
              return reply(response, 200, JSON.parse(stdout));
            } catch {
              return reply(response, 503, { error: '无法检测 Windows 游戏窗口。请从环境页检查 Python，确认控制台和游戏在同一用户会话。' });
            }
          }
          const download = /^\/api\/migration\/download\/(ppkdc-\d+\.zip)$/.exec(path);
          if (request.method === 'GET' && download) {
            response.setHeader('Content-Disposition', 'attachment; filename=' + download[1]);
            return await sendFile(response, join(migrations, download[1]), 'application/zip');
          }
          const training = /^\/api\/training\/([a-z0-9][a-z0-9_-]{0,100})\/(pause|resume|cancel)$/i.exec(path);
          if (request.method === 'POST') {
            const origin = request.headers.origin;
            if (origin && !['http://127.0.0.1:' + port, 'http://localhost:' + port].includes(origin)) {
              return reply(response, 403, { error: '请从本机训练台发起训练。' });
            }
            if (path === '/api/environment/configure') {
              if (!origin || origin !== 'http://' + request.headers.host) {
                return reply(response, 403, { error: '请从本机训练台配置环境。' });
              }
              if (request.headers['content-type'] !== 'application/json') {
                return reply(response, 415, { error: '需要 JSON 请求。' });
              }
              if (environmentSetup.status?.running || managingAssets || exporting || diagnosticRuns.size || drivers.running ||
                jobs.list().some(job => job.slotOccupied)) {
                return reply(response, 409, { error: '请先暂停本机训练，或等待当前资源、重测和迁移操作结束。' });
              }
              const work = environmentSetup.start(async context => {
                const report = await checkEnvironment(true);
                if (report.readiness.ready) return context.log('训练环境已就绪，无需安装。');
                try {
                  if (report.readiness.missing.includes('多图车训练资源')) {
                    const { tracks, vehicles } = raceCatalog();
                    for (const [type, choices, id] of [['tracks', tracks, defaultSelection.track], ['vehicles', vehicles, defaultSelection.kart]]) {
                      if (choices.some(row => !row.reason) || registry().blocked[type].includes(id)) continue;
                      context.log('正在校验并补齐默认' + (type === 'tracks' ? '赛道。' : '车型。'));
                      await resources.enableResource(type, id);
                    }
                  }
                  await configureTrainingPython(root, python, report, context);
                } finally {
                  environmentRevision++;
                  environment = undefined;
                  await checkEnvironment(true);
                }
                if (!environment.readiness.ready) throw new Error('仍有项目未就绪 · ' + environment.readiness.missing.join('、'));
                context.log('训练环境已就绪。');
              });
              managingAssets = true;
              void work.finally(() => { managingAssets = false; });
              return reply(response, 202, { started: true });
            }
            if (path === '/api/migration/preview' || path === '/api/migration/restore') {
              if (request.headers['content-type'] !== 'application/zip') throw new TypeError('请选择 ZIP 迁移包。');
              return reply(response, 200, await receivePackage(request, path.endsWith('/restore')));
            }
            if (path.startsWith('/api/tuning/')) return reply(response, 409, { error: '该功能尚未开发完毕' });
            if (path === '/api/records/retention') {
              const retention = await readJson(request);
              if (exporting || held()) return reply(response, 409, { error: '请先完成当前迁移操作。' });
              return reply(response, 200, await records.setRetention(retention));
            }
            if (path === '/api/records/remove' || path === '/api/models/remove') {
              const { id } = await readJson(request);
              if (exporting || held()) return reply(response, 409, { error: '请先完成当前迁移操作。' });
              const related = path === '/api/models/remove' ? jobs.catalog().find(model => model.id === id)?.members : undefined;
              const names = related?.map(member => member.name) ?? [id];
              const checkModel = name => {
                if (drivers.uses(name)) throw Object.assign(new Error('正在补齐该模型的浏览器司机。'), { statusCode: 409 });
                if (diagnosticRuns.has(String(name).toLowerCase())) {
                  throw Object.assign(new Error('正在使用该模型重测。'), { statusCode: 409 });
                }
                if (remoteJobs().some(job => sameModelId(job.resume, name) &&
                  ['queued', 'running', 'evaluating'].includes(job.status))) {
                  throw Object.assign(new Error('该模型仍被训练节点使用。'), { statusCode: 409 });
                }
                return jobs.removeModel(name, true);
              };
              let removed;
              if (path === '/api/records/remove') removed = await records.remove(id);
              else if (names.filter(checkModel).length) {
                removingModels++;
                try { removed = await records.removeRuns(names, name => jobs.removeModel(name)); }
                finally { removingModels--; }
              }
              return reply(response, removed ? 200 : 404, removed ? { removed } : { error: '找不到所选项目。' });
            }
            const asset = /^\/api\/resources\/(tracks|vehicles)\/(enable|disable|import)$/.exec(path);
            if (asset || path === '/api/resources/container' || path === '/api/resources/native-assets') {
              if (managingAssets || exporting || diagnosticRuns.size ||
                  jobs.list().some(job => job.slotOccupied)) {
                return reply(response, 409, { error: '请暂停训练并等待当前资源或迁移操作完成。' });
              }
              managingAssets = true;
              try {
                if (path === '/api/resources/native-assets') {
                  return reply(response, 200, await resources.prepareNativeAssets((await readJson(request)).names));
                }
                if (!asset) return reply(response, 201, await resources.importContainer(url.searchParams.get('name'), request));
                const [, type, action] = asset;
                if (action === 'import') {
                  const imported = type === 'tracks' ? await resources.importCustomMap(await readBytes(request, 48 * 1024 ** 2))
                    : await resources.importCustomVehicle(await readJson(request, 13 * 1024 ** 2));
                  return reply(response, 201, imported);
                }
                const payload = await readJson(request);
                const changed = await (action === 'enable' ? resources.enableResource(type, payload.id)
                  : resources.disableResource(type, payload.id));
                return reply(response, 200, changed);
              } finally {
                managingAssets = false;
                environmentRevision++;
                environment = undefined;
                void checkEnvironment(true).catch(error => console.warn('资源变更后环境检测失败', error.message));
              }
            }
            if (path === '/api/models') {
              if (exporting) return reply(response, 409, { error: '正在建立迁移快照。' });
              return reply(response, 201, await receiveModel(request));
            }
            if (path === '/api/records') {
              const input = await readJson(request, 30_000_000);
              if (exporting) return reply(response, 409, { error: '正在建立迁移快照。' });
              const batch = Array.isArray(input) ? input : [input];
              if (!batch.length || batch.length > 100) throw new TypeError('每次导入 1 至 100 局。');
              const prepared = [];
              for (const entry of batch) prepared.push(await verifyRaceImport(entry));
              if (exporting) return reply(response, 409, { error: '正在建立迁移快照。' });
              const ids = await records.save(prepared);
              return reply(response, 201, { ids, discarded: batch.length - ids.length });
            }
            if (path === '/api/records/retest') {
              const { run, generation, scenario = 'standard-v1' } = await readJson(request);
              if (!validRunName(run)) throw new TypeError('模型任务编号无效。');
              const { requireScenario } = await import('./race-scenarios.mjs');
              requireScenario(scenario);
              const key = run.toLowerCase();
              if (held() || exporting || managingAssets || diagnosticRuns.has(key)) {
                return reply(response, 409, { error: '请等待当前重测、资源或迁移操作结束。' });
              }
              const directory = join(runs, run);
              const index = publishedState(directory);
              const selected = generation ?? index?.latest ?? 'legacy';
              const source = publishedFile(directory, 'policy.zip', index, selected);
              if (!existsSync(source)) return reply(response, 404, { error: '此任务没有可重测的模型封存。' });
              diagnosticRuns.add(key);
              let scratch;
              try {
                scratch = await mkdtemp(join(directory, '_retest-'));
                const { stdout } = await execute(python, [join(root, 'training', 'resample.py'), source,
                  scratch, selected, scenario], {
                  cwd: root, windowsHide: true, timeout: 300_000, maxBuffer: 64 * 1024,
                });
                const result = JSON.parse(stdout);
                const id = 'local~' + run + '~' + result.record;
                const file = join(scratch, result.record + '.json');
                if (result.outcome !== 'finished' || scenario !== 'standard-v1') {
                  const diagnostic = JSON.parse(await readFile(file, 'utf8'));
                  records.diagnostic(id, diagnostic);
                  await rm(file, { force: true });
                  return reply(response, 201, { ...result, id });
                }
                const destination = join(directory, 'records');
                await mkdir(destination, { recursive: true });
                await rename(file, join(destination, result.record + '.json'));
                await records.sweep();
                return reply(response, 201, { ...result, id: await records.replayable(id) ? id : null });
              } catch (error) {
                return reply(response, 422, { error: '无法重测 · ' + (error.stderr?.trim().split(/\r?\n/).at(-1) ?? error.message) });
              } finally {
                diagnosticRuns.delete(key);
                if (scratch) {
                  for (const file of await readdir(scratch)) await rm(join(scratch, file), { force: true });
                  await rmdir(scratch);
                }
              }
            }
            const payload = await readJson(request);
            if (path === '/api/drivers/update-missing') {
              if (exporting || held() || removingModels) return reply(response, 409, { error: '请等待模型清理或迁移完成。' });
              return reply(response, 202, drivers.start(jobs.catalog().flatMap(model => model.members)));
            }
            if (path === '/api/game-versions/select' || path === '/api/game-versions/install') {
              const revision = typeof payload.revision === 'string' ? payload.revision.toLowerCase() : null;
              if (!validRevision(revision)) throw new TypeError('请输入 KartSim 的完整 40 位提交号。');
              if (path.endsWith('/install') && !listGameVersions().some(row => row.revision === revision && row.compatible)) {
                try {
                  await execute(python, [join(root, 'tools', 'install-game-version.py'), revision], {
                    timeout: 240_000, windowsHide: true, maxBuffer: 64 * 1024,
                  });
                } catch (error) {
                  const detail = error.stderr?.trim().split(/\r?\n/).at(-1) ?? error.message;
                  throw Object.assign(new Error('游戏端安装失败 · ' + detail), { statusCode: 422 });
                }
              }
              if (path.endsWith('/select')) requestedGameVersion(revision);
              return reply(response, 200, { active: gameRevision, requested: requestedRevision(), versions: listGameVersions() });
            }
            if (path === '/api/personal-records') {
              const track = requireTrack(payload.track).id;
              if (payload.ms !== null && (!Number.isInteger(payload.ms) || payload.ms < 1 || payload.ms > 1_800_000)) {
                throw new TypeError('请输入 0.001 至 1,800 秒的有效用时。');
              }
              return reply(response, 200, await savePersonal(track, payload.ms));
            }
            const derive = /^\/api\/training\/([a-z0-9][a-z0-9_-]{0,100})\/derive$/i.exec(path);
            if (path === '/api/training/slots') {
              if (exporting || held()) return reply(response, 409, { error: '本机调度暂不可修改。' });
              return reply(response, 200, jobs.setSlots(payload.slots));
            }
            if (exporting && (path === '/api/training' || training || derive || path === '/api/migration/activate')) {
              return reply(response, 409, { error: '正在建立迁移快照。' });
            }
            if (path === '/api/migration/activate') {
              if (held()) {
                const requested = requestedRevision();
                if (requested !== gameRevision) {
                  throw Object.assign(new Error('请先安装并启动迁移目录选定的游戏端版本 · ' + requested), { statusCode: 409 });
                }
                const unavailable = jobs.list().find(job => job.queued && job.versionReady && job.queueProblem);
                if (unavailable) {
                  throw Object.assign(new Error('暂无法启用恢复调度 · ' + unavailable.name + ' · ' + unavailable.queueProblem),
                    { statusCode: 409 });
                }
              }
              await rm(migrationHold, { force: true });
              return reply(response, 200, { migrationHeld: false });
            }
            if (held() && (path === '/api/training' || derive || training?.[2] === 'resume')) {
              return reply(response, 409, { error: '恢复目录的调度已暂停，请在确认源机已停派后启用调度。' });
            }
            if (derive || training?.[2] === 'resume' || (path === '/api/training' && !payload.workerId)) {
              const { readiness } = await checkEnvironment();
              if (!readiness.ready) return reply(response, 409, { error: '训练环境待修复 · ' + readiness.missing.join('、') + '。请在设置中复检。' });
              if (exporting || held() || removingModels) return reply(response, 409, { error: '请等待模型清理或迁移完成。' });
            }
            if (derive) {
              if (managingAssets) return reply(response, 409, { error: '正在准备训练资源。' });
              if (payload.device === 'cuda' && !environment.compute.cuda) throw new TypeError('本机 PyTorch 当前无可用 CUDA。');
              return reply(response, 202, jobs.derive(derive[1], payload));
            }
            if (path === '/api/training' || training) {
              if (training?.[2] === 'resume' && drivers.uses(training[1])) {
                return reply(response, 409, { error: '请等待该模型的浏览器司机更新完成。' });
              }
              if (managingAssets && training?.[2] !== 'cancel') return reply(response, 409, { error: '正在准备训练资源。' });
              if (!training && payload.device === 'cuda' && (payload.workerId || !environment.compute.cuda)) {
                throw new TypeError('当前训练电脑的 PyTorch 无可用 CUDA。');
              }
              if (!training && payload.policyMode !== undefined && payload.policyMode !== 'full') {
                throw new TypeError('新训练仅支持模型全控。');
              }
              if (!training && payload.workerId && !sameSelection(payload, defaultSelection)) {
                throw new TypeError('多图车训练仅在本机可用。');
              }
              if (!training && payload.workerId && (payload.trainingHours || payload.targetRaces || payload.checkpointRaces || payload.automatic || payload.course)) {
                throw new TypeError('按局和固参自动训练目前使用本机训练槽。');
              }
              if (!training && payload.workerId && payload.customParameters !== undefined) {
                throw new TypeError('自定义模式目前使用本机训练槽。');
              }
              if (!training && payload.workerId && (payload.modelId || payload.modelLabel)) {
                throw new TypeError('按模型派发目前使用本机训练槽。');
              }
              return reply(response, 202, training ? jobs.update(training[1], training[2], payload)
                : payload.workerId ? fleet.enqueue(payload.workerId, payload) : jobs.start(payload));
            }
            if (path === '/api/migration/export') {
              if (drivers.running) return reply(response, 409, { error: '请等待浏览器司机更新完成再导出。' });
              if (exporting || managingAssets || jobs.list().some(job => job.slotOccupied) ||
                remoteJobs().some(job => ['running', 'pausing', 'evaluating'].includes(job.status))) {
                return reply(response, 409, { error: '导出前请暂停训练。' });
              }
              exporting = true;
              try {
                await writingPersonal;
                await records.waitForWrites();
                const file = 'ppkdc-' + Date.now() + '.zip';
                const report = await migrate('export', join(migrations, file));
                return reply(response, 200, { format: report.format, files: report.files, bytes: report.bytes,
                  downloadList: report.downloadList, url: '/api/migration/download/' + file });
              } finally {
                exporting = false;
              }
            }
          }
          return reply(response, 404, { error: '未知接口。' });
        } catch (error) {
          if (response.headersSent) return response.destroy(error);
          const status = error.statusCode ?? (error.code === 'ENOENT' ? 404
            : error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError ? 400 : 500);
          return reply(response, status, { error: error.message });
        }
      });
    },
  }],
});
await app.listen();
console.log('训练台 http://127.0.0.1:' + port + '/web/');
function pruneRecords() {
  if (!exporting && !held()) void records.sweep().catch(error => console.error('单局清理失败 · ' + error.message));
}
pruneRecords();
setInterval(pruneRecords, 5000).unref();
setInterval(() => {
  if (exporting || managingAssets || held()) return;
  try { jobs.advance(); } catch (error) { console.error(error.message); }
}, 2000).unref();
