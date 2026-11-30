import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function* upstreamAssetBytes(file, upstream) {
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
      throw new Error(file.name + ' 下载失败，HTTP ' + response.status);
    }
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > end - start + 1) throw new Error(file.name + ' 超出所请求的字节长度。');
      yield chunk;
    }
    if (length !== end - start + 1) throw new Error(file.name + ' 下载不完整。');
  }
}

export async function inspectOriginalResources(mirror, { verifyHashes = false, only } = {}) {
  const manifest = JSON.parse(await readFile(join(mirror, '__p3553', 'resources'), 'utf8'));
  if (manifest.version !== 'p3553' || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new TypeError('The pinned KartSim p3553 resource manifest is missing or invalid.');
  }

  const files = only === undefined ? manifest.files : manifest.files.filter(file => file.name === only);
  if (only !== undefined && files.length !== 1) throw new Error('The requested resource is missing from the manifest.');
  const report = {
    revision: manifest.revision, total: files.length, ready: 0, expectedBytes: 0,
    hashesChecked: verifyHashes, filesToReplace: [],
  };
  const names = new Set();
  for (const file of files) {
    if (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(file.name) || !Number.isSafeInteger(file.size) || file.size < 0 ||
        !/^[0-9a-f]{64}$/.test(file.sha256) || names.has(file.name.toLowerCase())) {
      throw new TypeError('The KartSim resource manifest contains an invalid entry.');
    }
    names.add(file.name.toLowerCase());
    report.expectedBytes += file.size;
    const path = join(mirror, 'p3553', file.name);
    let reason;
    try {
      const info = await stat(path);
      if (!info.isFile()) reason = 'missing';
      else if (info.size !== file.size) {
        const pointer = info.size <= 256 && (await readFile(path, 'utf8'))
          .startsWith('version https://git-lfs.github.com/spec/v1');
        reason = pointer ? 'git-lfs-pointer' : 'size-mismatch';
      } else if (verifyHashes && await hashFile(path) !== file.sha256) reason = 'hash-mismatch';
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      reason = 'missing';
    }
    if (reason) report.filesToReplace.push({ name: file.name, size: file.size, sha256: file.sha256, reason });
    else report.ready += 1;
  }
  return report;
}
