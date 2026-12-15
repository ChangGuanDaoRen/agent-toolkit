// 无依赖的最小 zip 读取：中央目录 → 本地文件头 → inflateRaw。
// 为什么自己写：DOCX / XLSX 就是一个 zip 包，Node 自带 zlib 就够；
// 为一个「读进 xml」的需求引入第三方 zip 库，等于给每个工作区多一份供应链与体积。
// 只支持 store（0）与 deflate（8）两种压缩——Office 文件只用这两种。
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;

/** 读出 zip 里所有条目的名字（不解压内容），用于判断这是不是合法的 OOXML 包。 */
export function listZipEntries(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP_NOT_FOUND_EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const names = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length) throw new Error('ZIP_TRUNCATED');
    if (buffer.readUInt32LE(offset) !== CEN_SIG) throw new Error('ZIP_BAD_CENTRAL_DIRECTORY');
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    names.push(buffer.slice(offset + 46, offset + 46 + nameLen).toString('utf8'));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** 读出 zip 里某一条目的内容（Buffer）。不存在返回 null。 */
export function readZipEntry(buffer, wanted) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP_NOT_FOUND_EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== CEN_SIG) throw new Error('ZIP_BAD_CENTRAL_DIRECTORY');
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.slice(offset + 46, offset + 46 + nameLen).toString('utf8');
    if (name === wanted) {
      // 本地头的 extra 字段长度可能与中央目录不同，必须按本地头算
      const localNameLen = buffer.readUInt16LE(localOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLen + localExtraLen;
      const raw = buffer.slice(start, start + compSize);
      if (method === 0) return raw;
      if (method === 8) return zlib.inflateRawSync(raw);
      throw new Error(`ZIP_UNSUPPORTED_METHOD:${method}`);
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}
