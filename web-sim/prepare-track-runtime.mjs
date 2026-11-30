import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

const release = new URL('../.runtime/KartSim-main/client/src/generated/vehicle.js', import.meta.url);
const sha256 = '1da6cc3cbba5efbf588612d7b9cb07e4e26a03db5e91146da8d3cfc64366df29';
const binding = Buffer.from('\nexport { trackMapOps as ppkdcTrackMapOps };\n');

// Expose the pinned release's own event parser and consumers from the extracted copy.
export async function prepareTrackRuntime() {
  const bytes = await readFile(release);
  const prepared = bytes.subarray(-binding.length).equals(binding);
  const source = prepared ? bytes.subarray(0, -binding.length) : bytes;
  if (createHash('sha256').update(source).digest('hex') !== sha256) {
    throw new Error('KartSim 赛道运行时代码与固定版本不符。请在新目录按迁移下载清单恢复 KartSim。');
  }
  if (prepared) return;
  const temporary = new URL('./vehicle-' + randomUUID() + '.tmp', release);
  try {
    await writeFile(temporary, Buffer.concat([source, binding]), { flag: 'wx' });
    await rename(temporary, release);
  } finally {
    await rm(temporary, { force: true });
  }
}
