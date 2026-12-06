import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, statfs, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, hostname, platform } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inspectOriginalResources } from './original-resources.mjs';
import { raceCatalog } from './race-catalog.mjs';
import { directoryOf, gameRevision, gameRoot, isGameVersionReady, requestedRevision } from './game-version.mjs';
import { pinnedGameRevision } from './recording-format.mjs';
import downloads from '../tools/downloads.json' with { type: 'json' };

const execute = promisify(execFile);

export async function inspectEnvironment(root, python, port, { setup = false } = {}) {
  const runtime = join(root, '.runtime');
  const revision = setup ? process.env.PPKDC_GAME_REVISION ?? requestedRevision() : gameRevision;
  const selectedRoot = setup ? directoryOf(revision) : gameRoot;
  const client = join(selectedRoot, 'client');
  const mirror = join(selectedRoot, 'mirror');
  const row = (name, ready, detail, repair) => ({ name, ready, detail, repair });
  async function gameRuntime() {
    const portable = join(runtime, 'game-dotnet', 'dotnet.exe');
    const local = existsSync(portable);
    try {
      const { stdout } = await execute(local ? portable : 'dotnet', ['--list-runtimes'], { timeout: 5000, windowsHide: true });
      if (/^Microsoft\.NETCore\.App 8\.0\.\d+ /m.test(stdout) && /^Microsoft\.WindowsDesktop\.App 8\.0\.\d+ /m.test(stdout)) {
        return row('本地游戏 .NET 8', true, local ? '项目内运行时就绪 · tools/start-local-game.cmd' : '系统运行时就绪');
      }
    } catch { /* Other clients can supply their own runtimes. */ }
    return row('本地游戏 .NET 8', null, '项目自带客户端的启动器需要 .NET 8 桌面运行时。',
      'tools/prepare-local-game-runtime.ps1');
  }
  async function dependencies() {
    try {
      const { stdout } = await execute(python, ['-c', [
        'import json,struct,sys,torch,gymnasium,numpy,onnx,stable_baselines3',
        'print(json.dumps({"python":sys.version.split()[0],"torch":torch.__version__,',
        '"ppo":stable_baselines3.__version__,"cuda":torch.cuda.is_available(),',
        '"devices":[torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())],',
        '"cudaRuntime":torch.version.cuda,"bits":8*struct.calcsize("P"),"cpu":torch.ones(1).sum().item()}))',
      ].join('\n')], { timeout: 60_000, windowsHide: true, maxBuffer: 8192 });
      const result = JSON.parse(stdout);
      if (!result.python.startsWith('3.12.') || result.bits !== 64) {
        return row('Python 与 PPO', false, `当前 Python ${result.python}（${result.bits} 位），需要 64 位 Python 3.12。`,
          'tools/prepare-training.ps1');
      }
      const check = row('Python 与 PPO', result.cpu === 1,
        'Python ' + result.python + ' · PyTorch ' + result.torch + ' · SB3 ' + result.ppo +
        (result.cuda ? ' · CPU 和 CUDA 训练可用' : ' · 当前运行时支持 CPU 训练'));
      check.compute = { cuda: result.cuda, cudaRuntime: result.cudaRuntime, devices: result.devices, torch: result.torch };
      return check;
    } catch {
      return row('Python 与 PPO', false, '缺少可运行的 Python 或训练依赖。', 'tools/prepare-training.ps1');
    }
  }
  const [training, original, storage, localGame, defaultAsset] = await Promise.all([
    dependencies(),
    inspectOriginalResources(mirror).catch(() => null),
    (async () => {
      try {
        await mkdir(runtime, { recursive: true });
        const marker = join(runtime, '.doctor-' + process.pid + '-' + Date.now());
        await writeFile(marker, 'ok', { flag: 'wx' });
        await unlink(marker);
        const disk = await statfs(runtime);
        return row('工作区存储', true, (disk.bavail * disk.bsize / 2 ** 30).toFixed(1) + ' GiB 可用，目录可写');
      } catch {
        return row('工作区存储', false, '运行目录不可写或无法读取磁盘状态。');
      }
    })(),
    gameRuntime(),
    setup ? inspectOriginalResources(mirror, { only: downloads.p3553.defaultFile }).catch(() => null) : null,
  ]);
  const catalogReady = existsSync(join(mirror, '__p3553', 'archive-index')) && existsSync(join(mirror, '__p3553', 'resources'));
  const { tracks, vehicles } = catalogReady && !setup ? raceCatalog() : { tracks: [], vehicles: [] };
  const readyTracks = tracks.filter(track => !track.reason).length;
  const missingTracks = tracks.filter(track => track.reason?.startsWith('缺失或大小异常')).length;
  const readyVehicles = vehicles.filter(kart => !kart.reason).length;
  const checks = [
    row('Node.js', Number(process.versions.node.split('.')[0]) >= 24, process.version),
    row('控制台端口', true, '127.0.0.1:' + port + ' 已响应'),
    row('KartSim 游戏端', isGameVersionReady(revision), revision, 'tools/prepare-web.ps1'),
    setup ? row('多图车训练资源', defaultAsset?.ready === 1, original ? `${original.ready}/${original.total} 个本机容器` : '资源尚未准备')
      : row('多图车训练资源', readyTracks > 0 && readyVehicles > 0,
        `${readyTracks}/${tracks.length} 张赛道 · ${readyVehicles}/${vehicles.length} 款车可选 · ${missingTracks} 项缺少本地容器`,
        readyTracks === 0 ? '在资源管理中下载或导入所需地图。' : null),
    row('KartSim 原版 3D 资源', null, original
      ? `原版页面联调用 · ${original.ready}/${original.total} 个文件大小匹配。`
      : '原版页面联调用 · 无法读取 p3553 清单。', 'node tools/check-kartsim-assets.mjs'),
    row('仿真与推理依赖',
      isGameVersionReady(pinnedGameRevision) &&
      existsSync(join(client, 'node_modules', 'vite', 'dist', 'node', 'index.js')) &&
      existsSync(join(client, 'node_modules', 'tsx', 'dist', 'loader.mjs')) &&
      existsSync(join(client, 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')) &&
      existsSync(join(root, 'web-sim', 'node_modules', 'onnxruntime-web', 'package.json')),
      'KartSim 固定步进与 ONNX Runtime Web', 'tools/prepare-web.ps1'),
    training, storage, localGame,
  ];
  const missing = checks.filter(check => check.ready === false).map(check => check.name);
  return {
    machine: hostname(), platform: platform(), cpus: availableParallelism(), port, checks,
    readiness: { ready: !missing.length, playback: missing.every(name => name === 'Python 与 PPO'),
      missing, checkedAt: new Date().toISOString() },
    compute: training.compute ?? { cuda: false, devices: [] },
  };
}
