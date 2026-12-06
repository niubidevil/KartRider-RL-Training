import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assetSource, inspectOriginalResources, upstreamAssetBytes } from '../web-sim/original-resources.mjs';
import { downloadAssetFiles } from '../tools/download-kartsim-assets.mjs';

test('resource downloads use the selected upstream revision even for previously packaged files', () => {
  const name = 'track_village_R01.rho';
  const file = { name, sha256: 'ed75a7e8f9a5161c8e098d8c5aa8b4a3919183ce06e5825a8ca5188a80bc7a64', size: 1329408 };
  const revision = '2'.repeat(40);
  const original = 'https://media.githubusercontent.com/media/kbl13350/KartSim/' + revision + '/mirror/p3553/' + name;
  assert.deepEqual(assetSource(file, revision, {}), { url: original, total: file.size });
  assert.equal(assetSource(file, '3'.repeat(40), {}).url, original.replace(revision, '3'.repeat(40)));
  assert.equal(assetSource(file, revision, { PPKDC_ASSET_GITHUB: 'owner/override', PPKDC_ASSET_GITHUB_REF: 'r1' }).url,
    'https://media.githubusercontent.com/media/owner/override/r1/mirror/p3553/' + name);
});

const upstream = 'https://media.githubusercontent.com/media/kbl13350/KartSim/' + 'a'.repeat(40) + '/mirror/p3553/';
const fileOf = (name, data) => ({ name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });

test('one missing file is verified before replacing the destination and never follows redirects', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-range-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = { ...fileOf('small.rho', Buffer.from('abc')), source: { url: upstream + 'small.rho', total: 3 } };
  let mode = 'ok';
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    assert.equal(options.headers.Range, undefined);
    assert.equal(address.href, upstream + 'small.rho');
    assert.equal(options.redirect, 'error');
    if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://example.org' } });
    return new Response(mode === 'corrupt' ? 'bad' : mode === 'wrong size' ? 'abcd' : 'abc');
  });
  assert.deepEqual(await downloadAssetFiles(directory, [file]), { downloaded: 1, failures: [] });
  for (mode of ['corrupt', 'wrong size', 'redirect']) {
    const result = await downloadAssetFiles(directory, [file]);
    assert.equal(result.downloaded, 0);
    assert.deepEqual(result.failures.map(item => item.name), [file.name]);
    assert.equal(await readFile(join(directory, file.name), 'utf8'), 'abc');
    assert.deepEqual(await readdir(directory), [file.name]);
  }
});

test('downloads verify each upstream file independently', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-pack-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = [['first.rho', 'first'], ['second.rho', 'second']].map(([name, data]) =>
    ({ ...fileOf(name, Buffer.from(data)), source: { url: upstream + name, total: data.length } }));
  let first = 'first';
  const request = t.mock.method(globalThis, 'fetch', async (address, options) => {
    assert.equal(options.headers.Range, undefined);
    return new Response(address.pathname.endsWith('/first.rho') ? first : 'second');
  });
  assert.deepEqual(await downloadAssetFiles(directory, files), { downloaded: 2, failures: [] });
  assert.equal(request.mock.callCount(), 2);
  assert.deepEqual((await readdir(directory)).sort(), files.map(file => file.name));
  assert.equal(await readFile(join(directory, 'second.rho'), 'utf8'), 'second');
  first = 'wrong';
  const retry = await downloadAssetFiles(directory, files);
  assert.equal(retry.downloaded, 1);
  assert.deepEqual(retry.failures.map(file => file.name), ['first.rho']);
  assert.equal(await readFile(join(directory, 'first.rho'), 'utf8'), 'first');
});

test('a large upstream file uses successive ranges and distinct request URLs', async t => {
  const chunk = 8 * 1024 ** 2;
  const file = { name: 'large.rho', size: chunk + 2 };
  const source = { url: upstream + file.name, total: file.size };
  const ranges = [];
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const range = options.headers.Range.slice(6);
    ranges.push(range);
    assert.equal(address.searchParams.get('range'), range);
    const [start, end] = range.split('-').map(Number);
    return new Response(Buffer.alloc(end - start + 1), { status: 206, headers: {
      'content-range': 'bytes ' + range + '/' + source.total,
    } });
  });
  let size = 0;
  for await (const bytes of upstreamAssetBytes(file, source)) size += bytes.length;
  assert.equal(size, file.size);
  assert.deepEqual(ranges, ['0-' + (chunk - 1), chunk + '-' + (chunk + 1)]);
});

test('the original-resource check reports LFS pointers, missing files and corrupt payloads', async t => {
  const mirror = await mkdtemp(join(tmpdir(), 'ppkdc-assets-'));
  t.after(() => rm(mirror, { recursive: true }));
  const manifestDirectory = join(mirror, '__p3553');
  const resourceDirectory = join(mirror, 'p3553');
  await Promise.all([mkdir(manifestDirectory), mkdir(resourceDirectory)]);
  const payload = Buffer.alloc(384, 'A');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const files = ['valid.rho', 'pointer.rho', 'missing.rho', 'short.rho', 'corrupt.rho']
    .map(name => ({ name, size: payload.length, sha256 }));
  await Promise.all([
    writeFile(join(manifestDirectory, 'resources'), JSON.stringify({ version: 'p3553', files })),
    writeFile(join(resourceDirectory, 'valid.rho'), payload),
    writeFile(join(resourceDirectory, 'pointer.rho'), 'version https://git-lfs.github.com/spec/v1\n'),
    writeFile(join(resourceDirectory, 'short.rho'), 'incomplete'),
    writeFile(join(resourceDirectory, 'corrupt.rho'), Buffer.alloc(payload.length)),
  ]);

  assert.equal((await inspectOriginalResources(mirror)).ready, 2);
  const checked = await inspectOriginalResources(mirror, { verifyHashes: true });
  assert.equal(checked.ready, 1);
  assert.equal(checked.expectedBytes, payload.length * files.length);
  assert.deepEqual(checked.filesToReplace.map(({ name, reason }) => [name, reason]), [
    ['pointer.rho', 'git-lfs-pointer'], ['missing.rho', 'missing'],
    ['short.rho', 'size-mismatch'], ['corrupt.rho', 'hash-mismatch'],
  ]);
});
