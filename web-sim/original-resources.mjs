import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import downloads from '../tools/downloads.json' with { type: 'json' };

export async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// The selected revision supplies both the LFS bytes and their expected manifest identity.
export function assetSource(file, revision = downloads.kartsim.defaultCommit, overrides = process.env) {
  const ownerRepo = overrides.PPKDC_ASSET_GITHUB || downloads.kartsim.repository;
  const version = overrides.PPKDC_ASSET_GITHUB_REF || revision;
  if (!/^[\w.-]+\/[\w.-]+$/.test(ownerRepo) || !/^[\w-][\w.-]*$/.test(version)) {
    throw new Error('GitHub 资源仓库或版本引用无效。');
  }
  return { url: 'https://media.githubusercontent.com/media/' + ownerRepo + '/' + version +
    '/mirror/p3553/' + encodeURIComponent(file.name), total: file.size };
}

async function* transfer(source, start, size, ranged) {
  if (!size) return;
  const end = start + size - 1;
  const range = ranged ? `bytes=${start}-${end}` : undefined;
  const url = new URL(source.url);
  if (range) url.searchParams.set('range', `${start}-${end}`);
  const options = { headers: range ? { Range: range, 'Accept-Encoding': 'identity' } : { 'Accept-Encoding': 'identity' },
    signal: AbortSignal.timeout(65_000), redirect: 'error' };
  const response = await fetch(url, options);
  if (!response.body || response.status !== (ranged ? 206 : 200) ||
      (ranged && response.headers.get('content-range') !== `bytes ${start}-${end}/${source.total}`)) {
    await response.body?.cancel();
    throw new Error('资源响应与所请求的字节范围不符，HTTP ' + response.status);
  }
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > size) throw new Error('资源超出所请求的字节长度。');
    yield chunk;
  }
  if (length !== size) throw new Error('资源下载不完整。');
}

export async function* upstreamAssetBytes(file, source = assetSource(file)) {
  const segment = 8 * 1024 ** 2;
  const ranged = file.size > segment;
  for (let consumed = 0; consumed < file.size; consumed += segment) {
    yield* transfer(source, consumed, Math.min(segment, file.size - consumed), ranged);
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
