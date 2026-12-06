import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { dirname, join, resolve, delimiter } from 'node:path';
import { launcherIdentity } from './launcher-identity.mjs';

export const projectPython = root => join(root, '.runtime', 'python', 'Scripts', 'python.exe');

export async function configureTrainingPython(root, python, report, { log, prepare }) {
  if (!report.readiness.missing.includes('Python 与 PPO')) return;
  if (resolve(python).toLowerCase() !== projectPython(root).toLowerCase()) {
    throw new Error('当前服务指定了自定义 Python。请修复该解释器，或取消 PPKDC_PYTHON 后重启以使用项目环境。');
  }
  log('正在准备项目内 Python 与 CPU 训练依赖。');
  await prepare('python');
}

function runPreparation(root, component, write) {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const script = component === 'python' ? 'prepare-training.ps1' : 'prepare-web.ps1';
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'tools', script)];
  if (component === 'assets') args.push('-AllAssets');
  if (component === 'python' && process.env.PPKDC_SETUP_PYTHON) args.push('-Python', process.env.PPKDC_SETUP_PYTHON);
  const env = { ...process.env, PSModulePath: join(shell, 'Modules'), PATH: dirname(process.execPath) + delimiter + process.env.PATH };
  return new Promise((resolve, reject) => {
    const child = spawn(join(shell, 'powershell.exe'), args, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', write);
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`${script} 退出（${code ?? signal}）。`)));
  });
}

export function createEnvironmentSetup(root, run = runPreparation) {
  const { workspace } = launcherIdentity(root);
  const lockPath = '\\\\.\\pipe\\ppkdc-setup-' + workspace;
  let status;
  return {
    get status() { return status; },
    start(work) {
      if (process.platform !== 'win32') throw Object.assign(new Error('自动环境配置目前仅支持 Windows。'), { statusCode: 409 });
      if (status?.running) throw Object.assign(new Error('正在配置环境，请等待当前操作结束。'), { statusCode: 409 });
      const operation = status = { running: true, log: '', exitCode: null };
      const write = text => { operation.log = (operation.log + text).slice(-12000); };
      return (async () => {
        const lock = createServer(socket => socket.destroy());
        try {
          lock.listen(lockPath);
          await once(lock, 'listening');
          await work({ log: text => write(text + '\n'), prepare: component => run(root, component, write) });
          operation.exitCode = 0;
        } catch (error) {
          write('\n' + (error.code === 'EADDRINUSE' ? '此项目正在另一页面配置环境，请等待完成后重试。' : error.message) + '\n');
          operation.exitCode = 1;
        } finally {
          lock.close();
          operation.running = false;
        }
      })();
    },
  };
}
