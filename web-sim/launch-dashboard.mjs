import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launcherIdentity } from './launcher-identity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const service = process.argv[2] === 'web-sim/bootstrap.mjs' ? 'setup' : 'dashboard';
const port = Number(service === 'setup' ? process.env.PPKDC_SETUP_PORT ?? 8792 : process.env.PPKDC_PORT ?? 8790);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本机端口无效。');
const base = `http://127.0.0.1:${port}`;
const page = base + (service === 'setup' ? '/' : '/web/');
const identity = launcherIdentity(root, service);

async function probe() {
  try {
    const response = await fetch(base + '/api/launcher', { signal: AbortSignal.timeout(2500) });
    const data = response.ok ? await response.json() : null;
    return data?.service === identity.service && data.workspace === identity.workspace ? 'ready' : 'occupied';
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'pending';
    return error.cause?.code === 'ECONNREFUSED' ? 'free' : 'occupied';
  }
}

function openBrowser() {
  console.log('打开 ' + page);
  const shell = join(process.env.SystemRoot, 'System32', 'rundll32.exe');
  const browser = spawn(shell, ['url.dll,FileProtocolHandler', page], { windowsHide: true, stdio: 'ignore' });
  browser.on('error', () => console.error('未能打开浏览器，请手动访问 ' + page));
  browser.unref();
}

let state = await probe();
for (let retries = 0; state === 'pending' && retries < 2; retries++) state = await probe();
if (state === 'ready') openBrowser();
else if (state === 'pending') throw new Error(`端口 ${port} 已连接，但本机服务未响应。请稍后重试。`);
else if (state === 'occupied') throw new Error(`端口 ${port} 被其他服务占用。请关闭该服务或更改 ${service === 'setup' ? 'PPKDC_SETUP_PORT' : 'PPKDC_PORT'} 后重试。`);
else {
  const child = spawn(process.execPath, [service === 'setup' ? 'web-sim/bootstrap.mjs' : 'web-sim/server.mjs'],
    { cwd: root, stdio: 'inherit', windowsHide: true });
  const exited = new Promise(resolve => {
    child.once('exit', code => resolve(code ?? 1));
    child.once('error', error => { console.error(error.message); resolve(1); });
  });
  const ready = (async () => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null && child.pid) {
      if (await probe() === 'ready') return true;
      await delay(300, undefined, { ref: false });
    }
    return false;
  })();
  const result = await Promise.race([ready, exited]);
  if (result === true) {
    openBrowser();
    process.exitCode = await exited;
  } else if (result === false) {
    child.kill();
    throw new Error(`本机服务未在端口 ${port} 就绪。`);
  } else process.exitCode = result || 1;
}
