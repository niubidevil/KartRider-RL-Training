import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, statfs, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, hostname, platform } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hashFile, inspectOriginalResources } from './original-resources.mjs';
import { raceCatalog } from './race-catalog.mjs';

const execute = promisify(execFile);
const trackHash = 'ed75a7e8f9a5161c8e098d8c5aa8b4a3919183ce06e5825a8ca5188a80bc7a64';

export async function inspectEnvironment(root, python, port) {
  const runtime = join(root, '.runtime');
  const client = join(runtime, 'KartSim-main', 'client');
  const mirror = join(runtime, 'KartSim-main', 'mirror');
  const container = join(mirror, 'p3553', 'track_village_R01.rho');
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
        '"bits":8*struct.calcsize("P"),"cpu":torch.ones(1).sum().item()}))',
      ].join('\n')], { timeout: 25_000, windowsHide: true, maxBuffer: 8192 });
      const result = JSON.parse(stdout);
      if (!result.python.startsWith('3.12.') || result.bits !== 64) {
        return row('Python 与 PPO', false, `当前 Python ${result.python}（${result.bits} 位），需要 64 位 Python 3.12。`,
          'tools/prepare-training.ps1');
      }
      return row('Python 与 PPO', result.cpu === 1,
        'Python ' + result.python + ' · PyTorch ' + result.torch + ' · SB3 ' + result.ppo +
        (result.cuda ? ' · 可用 CUDA，本项目当前选用 CPU' : ' · CPU 训练可用'));
    } catch {
      return row('Python 与 PPO', false, '缺少可运行的 Python 或训练依赖。', 'tools/prepare-training.ps1');
    }
  }
  const [training, resource, original, storage, localGame] = await Promise.all([
    dependencies(),
    hashFile(container).then(hash => hash === trackHash, () => false),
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
  ]);
  const { tracks, vehicles } = raceCatalog();
  const readyTracks = tracks.filter(track => !track.reason).length;
  const missingTracks = tracks.filter(track => track.reason?.startsWith('缺失或大小异常')).length;
  const readyVehicles = vehicles.filter(kart => !kart.reason).length;
  return {
    machine: hostname(), platform: platform(), cpus: availableParallelism(), port,
    checks: [
      row('Node.js', Number(process.versions.node.split('.')[0]) >= 24, process.version),
      row('控制台端口', true, '127.0.0.1:' + port + ' 已响应'),
      row('KartSim 赛道', resource, resource ? 'p3553 · 城镇高速公路 SHA-256 一致' : '容器缺失或 SHA-256 不匹配。',
        'tools/prepare-web.ps1'),
      row('多图车训练资源', missingTracks ? false : readyTracks > 0,
        `${readyTracks}/${tracks.length} 张赛道 · ${readyVehicles}/${vehicles.length} 款车可选 · ${missingTracks} 项缺少本地容器`,
        missingTracks ? '在环境准备页选择「下载并校验完整赛道资源」，或运行 tools/prepare-web.ps1 -AllAssets' : null),
      row('KartSim 原版 3D 资源', null, original
        ? `原版页面联调用 · ${original.ready}/${original.total} 个文件大小匹配。`
        : '原版页面联调用 · 无法读取 p3553 清单。', 'node tools/check-kartsim-assets.mjs'),
      row('仿真与推理依赖',
        existsSync(join(client, 'node_modules', 'tsx', 'dist', 'loader.mjs')) &&
        existsSync(join(root, 'web-sim', 'node_modules', 'onnxruntime-web', 'package.json')),
        'KartSim 固定步进与 ONNX Runtime Web', 'tools/prepare-web.ps1'),
      training, storage, localGame,
    ],
  };
}
