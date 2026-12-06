import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectEnvironment } from './doctor.mjs';
import { configureTrainingPython, createEnvironmentSetup, projectPython } from './environment-setup.mjs';
import { launcherIdentity } from './launcher-identity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const python = process.env.PPKDC_PYTHON ?? projectPython(root);
const port = Number(process.env.PPKDC_SETUP_PORT ?? '8792');
const trainerPort = Number(process.env.PPKDC_PORT ?? '8790');
const setup = createEnvironmentSetup(root);
const identity = launcherIdentity(root, 'setup');
let launchError;
const styles = await readFile(join(root, 'web', 'style.css'), 'utf8');
const page = await readFile(join(root, 'web', 'setup.html'), 'utf8');
const downloads = await readFile(join(root, 'tools', 'downloads.json'), 'utf8');
const inspectSetup = () => inspectEnvironment(root, python, port, { setup: true });

function respond(response, code, type, text) {
  response.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(text);
}

async function trainerState() {
  try {
    const response = await fetch('http://127.0.0.1:' + trainerPort + '/api/status', { signal: AbortSignal.timeout(1200) });
    const status = response.ok ? await response.json() : null;
    return status && Array.isArray(status.jobs) && Array.isArray(status.runs) && typeof status.remoteEnabled === 'boolean'
      ? 'running' : 'occupied';
  } catch (error) {
    return error.cause?.code === 'ECONNREFUSED' ? 'free' : 'occupied';
  }
}

const server = createServer(async (request, response) => {
  const json = (code, data) => respond(response, code, 'application/json', JSON.stringify(data));
  const origin = request.headers.origin;
  if (origin && origin !== 'http://127.0.0.1:' + port) return json(403, { error: '只允许从本机环境页操作。' });
  try {
    if (request.method === 'GET' && request.url === '/') return respond(response, 200, 'text/html', page);
    if (request.method === 'GET' && request.url === '/api/launcher') return json(200, identity);
    if (request.method === 'GET' && request.url === '/style.css') return respond(response, 200, 'text/css', styles);
    if (request.method === 'GET' && request.url === '/api/download-list') return respond(response, 200, 'application/json', downloads);
    if (request.method === 'GET' && request.url === '/api/doctor') {
      const [environment, state] = await Promise.all([inspectSetup(), trainerState()]);
      const detail = state === 'running' ? '训练台已就绪' : state === 'free' ? '端口可用' : '被其他服务占用或未响应';
      environment.checks.push({ name: '训练台端口', ready: state !== 'occupied', detail: `${trainerPort} · ${detail}`,
        repair: state === 'occupied' ? '启动前设置 PPKDC_PORT 为可用端口' : undefined });
      return json(200, environment);
    }
    if (request.method === 'GET' && request.url === '/api/repair') {
      return json(200, { repair: launchError ?? setup.status, trainer: 'http://127.0.0.1:' + trainerPort + '/web/' });
    }
    if (request.method === 'POST' && ['/api/repair/all', '/api/repair/web', '/api/repair/assets', '/api/repair/python', '/api/repair/start'].includes(request.url)) {
      if (request.headers['content-type'] !== 'application/json') return json(415, { error: '需要 JSON 请求。' });
      if (setup.status?.running) return json(409, { error: '等待当前准备操作结束。' });
      launchError = undefined;
      if (request.url === '/api/repair/start') {
        const report = await inspectSetup();
        if (report.readiness.missing.some(name => ['KartSim 游戏端', '仿真与推理依赖'].includes(name))) {
          return json(409, { error: '请先准备 KartSim 游戏端和网页依赖。' });
        }
        const state = await trainerState();
        if (state === 'occupied') return json(409, { error: `训练台端口 ${trainerPort} 已占用，请设置 PPKDC_PORT。` });
        if (state === 'free') {
          const child = spawn(process.execPath, ['web-sim/server.mjs'], {
            cwd: root, windowsHide: true, detached: true, stdio: 'ignore',
          });
          child.on('error', error => { launchError = { running: false, exitCode: 1, log: error.message }; });
          child.unref();
        }
        return json(202, { trainer: 'http://127.0.0.1:' + trainerPort + '/web/' });
      }
      const component = request.url.split('/').at(-1);
      void setup.start(async context => {
        const { prepare, log } = context;
        if (component === 'all' || component === 'python') {
          const report = await inspectSetup();
          const needsWeb = component === 'all' && report.readiness.missing.some(name =>
            ['KartSim 游戏端', '多图车训练资源', '仿真与推理依赖'].includes(name));
          if ((needsWeb || report.readiness.missing.includes('Python 与 PPO')) && await trainerState() === 'running') {
            throw new Error('训练台已启动。请在训练台的「设置 → 环境检测」配置，或关闭训练台后在这里重试。');
          }
          if (needsWeb) {
            log('正在准备 KartSim、网页依赖与默认赛道。');
            await prepare('web');
          }
          await configureTrainingPython(root, python, report, context);
          if (component === 'all') {
            const after = await inspectSetup();
            if (!after.readiness.ready) throw new Error('仍有项目未就绪 · ' + after.readiness.missing.join('、'));
            log('训练环境已就绪。');
          }
        } else {
          if (await trainerState() === 'running') throw new Error('请先关闭训练台，再准备网页或完整资源。');
          await prepare(component);
        }
      });
      return json(202, { started: true });
    }
    return json(404, { error: '未知接口。' });
  } catch (error) {
    return json(error.statusCode ?? 500, { error: error.message });
  }
});
server.listen(port, '127.0.0.1', () => console.log('环境准备 http://127.0.0.1:' + port + '/'));
