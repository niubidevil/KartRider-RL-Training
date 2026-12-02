import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectEnvironment } from './doctor.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const python = process.env.PPKDC_PYTHON ?? join(root, '.runtime', 'python', 'Scripts', 'python.exe');
const port = Number(process.env.PPKDC_SETUP_PORT ?? '8792');
const trainerPort = Number(process.env.PPKDC_PORT ?? '8790');
let repair;
const styles = await readFile(join(root, 'web', 'style.css'), 'utf8');
const page = await readFile(join(root, 'web', 'setup.html'), 'utf8');
const downloads = await readFile(join(root, 'tools', 'downloads.json'), 'utf8');

function respond(response, code, type, text) {
  response.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(text);
}

function run(executable, args, env = process.env) {
  const operation = { running: true, log: '', exitCode: null };
  repair = operation;
  const child = spawn(executable, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', message => { operation.log = (operation.log + message).slice(-6000); });
  }
  child.on('error', error => { operation.log = error.message; });
  child.on('close', async exitCode => {
    operation.exitCode = exitCode;
    try {
      if (exitCode === 0 && await trainerState() === 'running') {
        const report = await fetch('http://127.0.0.1:' + trainerPort + '/api/environment', { signal: AbortSignal.timeout(65000) });
        await report.arrayBuffer();
      }
    } catch { /* The dashboard also offers an explicit environment check. */ }
    finally { operation.running = false; }
  });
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
    if (request.method === 'GET' && request.url === '/style.css') return respond(response, 200, 'text/css', styles);
    if (request.method === 'GET' && request.url === '/api/download-list') return respond(response, 200, 'application/json', downloads);
    if (request.method === 'GET' && request.url === '/api/doctor') {
      const [environment, state] = await Promise.all([inspectEnvironment(root, python, port), trainerState()]);
      const detail = state === 'running' ? '训练台已就绪' : state === 'free' ? '端口可用' : '被其他服务占用或未响应';
      environment.checks.push({ name: '训练台端口', ready: state !== 'occupied', detail: `${trainerPort} · ${detail}`,
        repair: state === 'occupied' ? '启动前设置 PPKDC_PORT 为可用端口' : undefined });
      return json(200, environment);
    }
    if (request.method === 'GET' && request.url === '/api/repair') {
      return json(200, { repair, trainer: 'http://127.0.0.1:' + trainerPort + '/web/' });
    }
    if (request.method === 'POST' && ['/api/repair/web', '/api/repair/assets', '/api/repair/python', '/api/repair/start'].includes(request.url)) {
      if (request.headers['content-type'] !== 'application/json') return json(415, { error: '需要 JSON 请求。' });
      if (request.url === '/api/repair/start') {
        const report = await inspectEnvironment(root, python, port);
        if (!report.checks.find(row => row.name === '仿真与推理依赖')?.ready) {
          return json(409, { error: '请先准备 KartSim 游戏端和网页依赖。' });
        }
        const state = await trainerState();
        if (state === 'occupied') return json(409, { error: `训练台端口 ${trainerPort} 已占用，请设置 PPKDC_PORT。` });
        if (state === 'free') {
          const child = spawn(process.execPath, ['web-sim/server.mjs'], {
            cwd: root, windowsHide: true, detached: true, stdio: 'ignore',
          });
          child.on('error', error => { repair = { running: false, log: error.message }; });
          child.unref();
        }
        return json(202, { trainer: 'http://127.0.0.1:' + trainerPort + '/web/' });
      }
      if (repair?.running) return json(409, { error: '等待当前准备操作结束。' });
      const component = request.url.split('/').at(-1);
      if (process.platform === 'win32') {
        const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
        const script = component === 'python' ? 'prepare-training.ps1' : 'prepare-web.ps1';
        const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'tools', script)];
        if (component === 'assets') args.push('-AllAssets');
        if (component === 'python' && process.env.PPKDC_SETUP_PYTHON) args.push('-Python', process.env.PPKDC_SETUP_PYTHON);
        run(join(shell, 'powershell.exe'), args, { ...process.env, PSModulePath: join(shell, 'Modules') });
        return json(202, { started: true });
      }
      const installer = process.env.PPKDC_SETUP_PYTHON ?? (existsSync(python) ? python : 'python');
      run(installer, [join(root, 'tools', 'setup_runtime.py'), component]);
      return json(202, { started: true });
    }
    return json(404, { error: '未知接口。' });
  } catch (error) {
    return json(500, { error: error.message });
  }
});
server.listen(port, '127.0.0.1', () => console.log('环境准备 http://127.0.0.1:' + port + '/'));
