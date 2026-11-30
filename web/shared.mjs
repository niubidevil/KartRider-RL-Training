export const get = id => document.getElementById(id);
export const clock = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(3) + ' 秒' : '—';
export const raceClock = ms => Number.isFinite(ms)
  ? Math.floor(ms / 60_000) + ':' + ((ms % 60_000) / 1000).toFixed(3).padStart(6, '0') : '—';
const gameRevision = document.querySelector('meta[name="ppkdc-game-revision"]')?.content;

export async function request(path, options) {
  const headers = new Headers(options?.headers);
  if (gameRevision) headers.set('x-ppkdc-game-revision', gameRevision);
  const response = await fetch(path, { ...options, headers });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.error ?? '本地服务返回 ' + response.status);
  }
  return response;
}

export async function post(path, payload) {
  return (await request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })).json();
}
