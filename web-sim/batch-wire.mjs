const magic = 'PPKD';
const version = 1;
const headerSize = 16;
const sizeLimit = 16 * 1024 * 1024;
const operations = ['reset', 'drive', 'step', 'analysis'];

export async function* batchFrames(stream) {
  let input = Buffer.alloc(0);
  for await (const part of stream) {
    input = input.length ? Buffer.concat([input, part]) : part;
    while (input.length >= headerSize) {
      if (input.toString('ascii', 0, 4) !== magic || input.readUInt16LE(4) !== version) {
        throw new Error('批量采样帧的标记或版本不匹配。');
      }
      const kind = input.readUInt16LE(6);
      const requestId = input.readUInt32LE(8);
      const length = input.readUInt32LE(12);
      if (kind !== 1 || length < 2 || length > sizeLimit) throw new Error('批量采样帧头无效。');
      if (input.length < headerSize + length) break;
      yield { requestId, payload: input.subarray(headerSize, headerSize + length) };
      input = input.subarray(headerSize + length);
    }
  }
  if (input.length) throw new Error('批量采样进程收到不完整的帧。');
}

export function decodeBatch(data, size) {
  const count = data.readUInt16LE(0);
  if (count < 1 || count > size) throw new Error('批量环境数量无效。');
  let offset = 2;
  const result = [];
  const ids = new Set();
  for (let i = 0; i < count; ++i) {
    if (offset + 18 > data.length) throw new Error('批量环境条目截断。');
    const id = data.readUInt16LE(offset);
    const operation = operations[data.readUInt8(offset + 2)];
    const flags = data.readUInt8(offset + 3);
    const ticks = data.readUInt8(offset + 4);
    const action = data.readInt8(offset + 5);
    const cruise = data.readDoubleLE(offset + 6);
    const length = data.readUInt32LE(offset + 14);
    offset += 18;
    if (id >= size || ids.has(id) || !operation || flags & ~3 || length > 4096 || offset + length > data.length ||
        ((operation === 'drive' || operation === 'step') && (length || ticks < 1 || ticks > 64 ||
          (operation === 'drive' ? action < 0 || ((action & 4) && (action & 8)) : Math.abs(action) > 50))) ||
        (operation === 'reset' && (ticks || action)) || (operation === 'analysis' && (length || ticks || action)) ||
        !Number.isFinite(cruise) || cruise < 80 || cruise > 200) {
      throw new Error('无效或重复的批量环境条目。');
    }
    const extra = length ? JSON.parse(data.toString('utf8', offset, offset + length)) : {};
    if (!extra || Object.keys(extra).some(key => key !== 'scenario' && key !== 'practice')) throw new Error('未知重置选项。');
    const request = { operation, cruise, ticks, capture: Boolean(flags & 1), full: Boolean(flags & 2), ...extra };
    if (operation === 'drive') request.pressed = action;
    if (operation === 'step') request.offset = action;
    result.push({ id, request });
    ids.add(id);
    offset += length;
  }
  if (offset !== data.length) throw new Error('批量采样帧含额外数据。');
  return result;
}

export function batchResponse(requestId, rows, message) {
  const count = Buffer.alloc(2);
  count.writeUInt16LE(rows.length);
  const blocks = [count];
  for (const { id, result } of rows) {
    const { observation = [], ...state } = result;
    const meta = Buffer.from(JSON.stringify(state));
    const binary = Buffer.alloc(8 + observation.length * 4);
    binary.writeUInt16LE(id);
    binary.writeUInt16LE(observation.length, 2);
    binary.writeUInt32LE(meta.length, 4);
    for (const [index, value] of observation.entries()) binary.writeFloatLE(value, 8 + index * 4);
    blocks.push(binary, meta);
  }
  const data = message ? Buffer.from(message) : Buffer.concat(blocks);
  if (data.length > sizeLimit) throw new Error('批量采样响应超过大小上限。');
  const header = Buffer.alloc(headerSize);
  header.write(magic, 'ascii');
  header.writeUInt16LE(version, 4);
  header.writeUInt16LE(message ? 3 : 2, 6);
  header.writeUInt32LE(requestId, 8);
  header.writeUInt32LE(data.length, 12);
  return Buffer.concat([header, data]);
}
