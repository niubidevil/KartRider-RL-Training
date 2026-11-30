import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { hashFile, inspectOriginalResources } from '../web-sim/original-resources.mjs';

const mirror = fileURLToPath(new URL('../.runtime/KartSim-main/mirror/', import.meta.url));
const { p3553: plan } = JSON.parse(await readFile(new URL('./downloads.json', import.meta.url), 'utf8'));
const upstream = plan.urlBase;

async function* assetBytes(file) {
  const segment = 8 * 1024 ** 2;
  const url = upstream + encodeURIComponent(file.name);
  const segmented = file.size > segment;
  for (let start = 0; start < Math.max(file.size, 1); start += segment) {
    const end = Math.min(start + segment, file.size) - 1;
    const response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.timeout(65_000),
      headers: segmented ? { Range: `bytes=${start}-${end}` } : undefined,
    });
    if (!response.body || response.status !== (segmented ? 206 : 200) ||
        (segmented && response.headers.get('content-range') !== `bytes ${start}-${end}/${file.size}`)) {
      await response.body?.cancel();
      throw new Error('Unexpected upstream response: HTTP ' + response.status);
    }
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > end - start + 1) throw new Error('Upstream response exceeds the requested size.');
      yield chunk;
    }
    if (length !== end - start + 1) throw new Error('Incomplete upstream response.');
  }
}

async function fetchAsset(file) {
  const destination = join(mirror, 'p3553', file.name);
  const temporary = destination + '.' + randomUUID() + '.part';
  const hash = createHash('sha256');
  let received = 0;
  try {
    await pipeline(Readable.from(assetBytes(file), { objectMode: false }), new Transform({
      transform(chunk, _, callback) {
        received += chunk.length;
        if (received > file.size) return callback(new Error('Size exceeds the pinned manifest.'));
        hash.update(chunk);
        callback(null, chunk);
      },
    }), createWriteStream(temporary, { flags: 'wx' }));
    if (received !== file.size || hash.digest('hex') !== file.sha256) throw new Error('Size or SHA-256 mismatch.');
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

try {
  const manifestPath = join(mirror, plan.manifest);
  if (await hashFile(manifestPath) !== plan.manifestSha256 ||
      await hashFile(join(mirror, plan.index)) !== plan.indexSha256) {
    throw new Error('p3553 资源清单或索引 SHA-256 与下载清单不一致。');
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.revision !== plan.manifestRevision || manifest.files.length !== plan.files ||
      manifest.files.reduce((sum, file) => sum + file.size, 0) !== plan.bytes) {
    throw new Error('p3553 资源清单版本、文件数或总大小与下载清单不一致。');
  }
  if (process.argv.includes('--download-list')) {
    console.log(JSON.stringify(manifest.files.map(({ name, size, sha256 }) => ({
      path: 'p3553/' + name, url: upstream + encodeURIComponent(name), size, sha256,
    })), null, 2));
    process.exit(0);
  }
  const options = { verifyHashes: true, only: process.argv.includes('--default-only') ? plan.defaultFile : undefined };
  await mkdir(join(mirror, 'p3553'), { recursive: true });
  const importIndex = process.argv.indexOf('--from-data');
  const source = importIndex === -1 ? undefined : process.argv[importIndex + 1];
  if (importIndex !== -1 && (!source || source.startsWith('--') || !(await stat(source)).isDirectory())) {
    throw new Error('--from-data requires the path to a client Data directory.');
  }
  let inspection = await inspectOriginalResources(mirror, options);
  let imported = 0;
  if (source) {
    for (const file of inspection.filesToReplace) {
      const original = join(source, file.name);
      const size = await stat(original).then(info => info.isFile() ? info.size : -1, error => {
        if (error.code !== 'ENOENT') throw error;
        return -1;
      });
      if (size !== file.size || await hashFile(original) !== file.sha256) continue;
      const destination = join(mirror, 'p3553', file.name);
      const temporary = destination + '.' + randomUUID() + '.part';
      try {
        await copyFile(original, temporary);
        if (await hashFile(temporary) !== file.sha256) throw new Error(`Asset changed while copying ${file.name}.`);
        await rename(temporary, destination);
        imported += 1;
      } finally {
        await rm(temporary, { force: true });
      }
    }
    inspection = await inspectOriginalResources(mirror, options);
  }
  let downloaded = 0;
  const downloadFailures = [];
  if (process.argv.includes('--fetch-upstream') && inspection.filesToReplace.length) {
    const files = inspection.filesToReplace;
    let cursor = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (cursor < files.length) {
        const file = files[cursor++];
        try {
          await fetchAsset(file);
          downloaded += 1;
          if (downloaded % 25 === 0) console.error(`已下载并校验 ${downloaded}/${files.length} 个资源`);
        } catch (error) {
          downloadFailures.push({ name: file.name, message: error.message });
        }
      }
    }));
    inspection = await inspectOriginalResources(mirror, options);
  }
  const { filesToReplace, ...report } = inspection;
  const counts = {};
  for (const { reason } of filesToReplace) counts[reason] = (counts[reason] ?? 0) + 1;
  console.log(JSON.stringify({ ...report, imported, downloaded, counts,
    ...(process.argv.includes('--list') ? { filesToReplace, downloadFailures } : { downloadFailures: downloadFailures.slice(0, 5) }),
  }, null, 2));
  if (filesToReplace.length) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
