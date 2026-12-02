import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import downloads from '../tools/downloads.json' with { type: 'json' };
import releaseIndex from '../tools/p3553-release-index.json' with { type: 'json' };

export async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Resource identity comes from the selected game's manifest. Different game revisions can share a pack.
export function assetSource(file, revision = downloads.kartsim.commit, overrides = process.env) {
  const repository = overrides.PPKDC_ASSET_GITHUB;
  const ref = overrides.PPKDC_ASSET_GITHUB_REF;
  const entry = Object.hasOwn(releaseIndex.files, file.name) && releaseIndex.files[file.name];
  if (!repository && !ref && entry && entry[0] === file.sha256 && entry[1] === file.size) {
    const [, size, pack, offset] = entry;
    const total = releaseIndex.packs[pack];
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(total) || offset + size > total) {
      throw new Error('项目资源分包索引无效：' + file.name);
    }
    return { url: downloads.p3553.releaseBase + releaseIndex.release + '/' + encodeURIComponent(pack), offset, total };
  }
  if (!repository && !ref && revision === downloads.kartsim.commit) {
    return { url: downloads.p3553.urlBase + encodeURIComponent(file.name), total: file.size };
  }
  const ownerRepo = repository || 'kbl13350/KartSim';
  const version = ref || revision;
  if (!/^[\w.-]+\/[\w.-]+$/.test(ownerRepo) || !/^[\w-][\w.-]*$/.test(version)) {
    throw new Error('GitHub 资源仓库或版本引用无效。');
  }
  return { url: 'https://media.githubusercontent.com/media/' + ownerRepo + '/' + version +
    '/mirror/p3553/' + encodeURIComponent(file.name), total: file.size };
}

const releaseHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com',
  'github-releases.githubusercontent.com']);

async function releaseResponse(address, range, options) {
  const url = new URL(address);
  // Give distinct byte ranges different cache keys even for intermediaries that ignore Vary: Range.
  if (range) url.searchParams.set('range', range.slice(6));
  const initial = await fetch(url, { ...options, redirect: 'manual' });
  if (![301, 302, 303, 307, 308].includes(initial.status)) return initial;
  await initial.body?.cancel();
  const target = new URL(initial.headers.get('location') ?? '', url);
  if (target.protocol !== 'https:' || !releaseHosts.has(target.host) || target.username || target.password) {
    throw new Error('GitHub Release 返回了无效的资源重定向。');
  }
  if (range && target.host === 'release-assets.githubusercontent.com') target.searchParams.set('range', range.slice(6));
  return fetch(target, { ...options, redirect: 'error' });
}

async function* transfer(source, start, size, ranged) {
  if (!size) return;
  const end = start + size - 1;
  const range = ranged ? `bytes=${start}-${end}` : undefined;
  const options = { headers: range ? { Range: range, 'Accept-Encoding': 'identity' } : { 'Accept-Encoding': 'identity' },
    signal: AbortSignal.timeout(ranged || source.offset === undefined ? 65_000 : 30 * 60_000) };
  const response = source.offset === undefined
    ? await fetch(source.url, { ...options, redirect: 'error' })
    : await releaseResponse(source.url, range, options);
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

export function releasePackBytes(source) {
  return transfer(source, 0, source.total, false);
}

export async function* upstreamAssetBytes(file, source = assetSource(file)) {
  if (typeof source === 'string') source = { url: source + encodeURIComponent(file.name), total: file.size };
  const segment = 8 * 1024 ** 2;
  const ranged = source.offset !== undefined || file.size > segment;
  for (let consumed = 0; consumed < file.size; consumed += segment) {
    yield* transfer(source, (source.offset ?? 0) + consumed, Math.min(segment, file.size - consumed), ranged);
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
