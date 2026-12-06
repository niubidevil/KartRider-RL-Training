import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';

export function launcherIdentity(root, service) {
  const path = realpathSync(root);
  const workspace = createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex');
  return { workspace, service };
}
