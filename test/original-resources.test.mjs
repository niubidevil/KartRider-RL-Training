import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectOriginalResources } from '../web-sim/original-resources.mjs';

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
