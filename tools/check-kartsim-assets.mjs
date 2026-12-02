import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetSource, hashFile, inspectOriginalResources } from '../web-sim/original-resources.mjs';
import { downloadAssetFiles } from './download-kartsim-assets.mjs';

const mirror = fileURLToPath(new URL('../.runtime/KartSim-main/mirror/', import.meta.url));
const { p3553: plan } = JSON.parse(await readFile(new URL('./downloads.json', import.meta.url), 'utf8'));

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
    console.log(JSON.stringify(manifest.files.map(file => {
      const { url, offset, total } = assetSource(file);
      return { path: 'p3553/' + file.name, url, size: file.size, sha256: file.sha256,
        ...(offset !== undefined ? { range: `bytes=${offset}-${offset + file.size - 1}`, packSize: total } : {}) };
    }), null, 2));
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
  let downloadFailures = [];
  if (process.argv.includes('--fetch-upstream') && inspection.filesToReplace.length) {
    const files = inspection.filesToReplace.map(file => ({ ...file, source: assetSource(file) }));
    const result = await downloadAssetFiles(join(mirror, 'p3553'), files, count => {
      if (count % 25 === 0) console.error(`已下载并校验 ${count}/${files.length} 个资源`);
    });
    downloaded = result.downloaded;
    downloadFailures = result.failures;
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
