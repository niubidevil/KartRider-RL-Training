import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gameFiles } from '../web-sim/serve-game-files.mjs';

const serve = await gameFiles(fileURLToPath(new URL('../.runtime/KartSim-main/mirror/', import.meta.url)));
const port = Number(process.argv[2] ?? 8876);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid local server port.');

createServer(async (request, response) => {
  try {
    const path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    return await serve(request, response, path === '/' ? 'index.html' : path.slice(1));
  } catch {
    return response.writeHead(404).end();
  }
}).listen(port, '127.0.0.1', () => console.log(`KartSim original http://127.0.0.1:${port}/`));
