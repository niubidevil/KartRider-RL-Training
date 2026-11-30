import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await realpath(fileURLToPath(new URL('../.runtime/KartSim-main/mirror/', import.meta.url)));
const port = Number(process.argv[2] ?? 8876);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid local server port.');
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg', '.mp4': 'video/mp4',
};

function byteRange(header, size) {
  const coordinates = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!coordinates || (!coordinates[1] && !coordinates[2]) || !size) return null;
  const start = coordinates[1] ? Number(coordinates[1]) : Math.max(0, size - Number(coordinates[2]));
  const end = coordinates[1] && coordinates[2] ? Math.min(Number(coordinates[2]), size - 1) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : null;
}

createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return response.writeHead(405).end();
  let path;
  let length;
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    path = await realpath(resolve(root, pathname === '/' ? 'index.html' : pathname.slice(1)));
    const child = relative(root, path);
    if (isAbsolute(child) || child === '..' || child.startsWith('..' + sep)) return response.writeHead(404).end();
    const file = await stat(path);
    if (!file.isFile()) return response.writeHead(404).end();
    length = file.size;
  } catch {
    return response.writeHead(404).end();
  }
  const range = request.headers.range && byteRange(request.headers.range, length);
  if (request.headers.range && !range) return response.writeHead(416, { 'Content-Range': `bytes */${length}` }).end();
  response.writeHead(range ? 206 : 200, {
    'Content-Type': types[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes', 'Content-Length': range ? range.end - range.start + 1 : length,
    ...(range && { 'Content-Range': `bytes ${range.start}-${range.end}/${length}` }),
  });
  if (request.method === 'HEAD') return response.end();
  const content = createReadStream(path, range || {});
  content.on('error', () => response.destroy());
  response.on('close', () => content.destroy());
  content.pipe(response);
}).listen(port, '127.0.0.1', () => console.log(`KartSim original http://127.0.0.1:${port}/`));
