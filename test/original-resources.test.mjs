import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assetSource, inspectOriginalResources, upstreamAssetBytes } from '../web-sim/original-resources.mjs';
import { downloadAssetFiles } from '../tools/download-kartsim-assets.mjs';
import releaseIndex from '../tools/p3553-release-index.json' with { type: 'json' };

test('release routing matches the selected manifest, including across game revisions', () => {
  const name = 'track_village_R01.rho';
  const [sha256, size, pack, offset] = releaseIndex.files[name];
  const file = { name, sha256, size };
  const revision = '2'.repeat(40);
  const source = assetSource(file, revision, {});
  assert.ok(source.url.startsWith('https://github.com/niubidevil/KartRider-RL-Training/releases/download/'));
  assert.ok(source.url.endsWith('/' + releaseIndex.release + '/' + pack));
  assert.equal(source.offset, offset);
  assert.equal(source.total, releaseIndex.packs[pack]);
  const original = 'https://media.githubusercontent.com/media/kbl13350/KartSim/' + revision + '/mirror/p3553/' + name;
  assert.equal(assetSource({ ...file, sha256: '1'.repeat(64) }, revision, {}).url, original);
  assert.equal(assetSource({ ...file, size: size + 1 }, revision, {}).url, original);
  assert.equal(assetSource(file, revision, { PPKDC_ASSET_GITHUB: 'owner/override', PPKDC_ASSET_GITHUB_REF: 'r1' }).url,
    'https://media.githubusercontent.com/media/owner/override/r1/mirror/p3553/' + name);
});

const packUrl = 'https://github.com/niubidevil/KartRider-RL-Training/releases/download/test/fixture.zip';
const cdnUrl = 'https://release-assets.githubusercontent.com/fixture?sig=test';
const fileOf = (name, data) => ({ name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });

test('one missing file is fetched using the exact range and verified before replacing the destination', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-range-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = { ...fileOf('small.rho', Buffer.from('abc')), source: { url: packUrl, offset: 41, total: 103 } };
  let mode = 'ok';
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    assert.equal(options.headers.Range, 'bytes=41-43');
    assert.equal(address.searchParams.get('range'), '41-43');
    if (address.host === 'github.com') {
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: mode === 'unsafe' ? 'https://example.org' : cdnUrl } });
    }
    assert.equal(address.host, 'release-assets.githubusercontent.com');
    assert.equal(address.searchParams.get('sig'), 'test');
    assert.equal(options.redirect, 'error');
    return new Response(mode === 'corrupt' ? 'bad' : 'abc', {
      status: 206, headers: { 'content-range': 'bytes 41-43/' + (mode === 'wrong size' ? '104' : '103') },
    });
  });
  assert.deepEqual(await downloadAssetFiles(directory, [file]), { downloaded: 1, failures: [] });
  for (mode of ['corrupt', 'wrong size', 'unsafe']) {
    const result = await downloadAssetFiles(directory, [file]);
    assert.equal(result.downloaded, 0);
    assert.deepEqual(result.failures.map(item => item.name), [file.name]);
    assert.equal(await readFile(join(directory, file.name), 'utf8'), 'abc');
    assert.deepEqual(await readdir(directory), [file.name]);
  }
});

test('a fresh setup fetches one complete pack and checks every extracted file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ppkdc-pack-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const payload = Buffer.from('--first--second--');
  const files = [['first.rho', 'first', 2], ['second.rho', 'second', 9]].map(([name, data, offset]) =>
    ({ ...fileOf(name, Buffer.from(data)), source: { url: packUrl, offset, total: payload.length } }));
  const request = t.mock.method(globalThis, 'fetch', async (_address, options) => {
    assert.equal(options.headers.Range, undefined);
    return new Response(payload);
  });
  assert.deepEqual(await downloadAssetFiles(directory, files), { downloaded: 2, failures: [] });
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual((await readdir(directory)).sort(), files.map(file => file.name));
  assert.equal(await readFile(join(directory, 'second.rho'), 'utf8'), 'second');
  payload[2] ^= 1;
  const retry = await downloadAssetFiles(directory, files);
  assert.equal(retry.downloaded, 1);
  assert.deepEqual(retry.failures.map(file => file.name), ['first.rho']);
  assert.equal(await readFile(join(directory, 'first.rho'), 'utf8'), 'first');
});

test('a large file uses successive pack offsets and distinct request URLs', async t => {
  const chunk = 8 * 1024 ** 2;
  const file = { name: 'large.rho', size: chunk + 2 };
  const source = { url: packUrl, offset: 100, total: chunk + 400 };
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
  assert.deepEqual(ranges, ['100-' + (chunk + 99), (chunk + 100) + '-' + (chunk + 101)]);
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
