/**
 * 极简 ZIP 读写（deflate 压缩，method 8），仅用于本地备份。
 * 不依赖第三方原生模块，避免 electron-rebuild / node-gyp 编译问题。
 * 支持中文文件名（UTF-8，通用标志位 bit 11）。
 *
 * @file zip.ts
 * @description 用 Node 内置 zlib 实现极简 ZIP 打包/解包，供本地备份导入导出使用
 * @dependencies node:zlib（deflateRawSync / inflateRawSync）
 * @usedBy data/backup.ts（createZip / readZip）、ipc.ts（备份预览时 readZip）
 * @note 写入用 deflate 压缩（method 8），读取按 method 分支解压；文件名用 UTF-8 标志位以支持中文
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib'

interface ZipEntry {
  name: string
  data: Buffer
  crc: number
  compressed: Buffer
  method: number
}

/** 标准 CRC-32（多项式 0xEDB88320），ZIP 条目头需要原始数据的校验值 */
function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 打包：entries = { 路径 -> UTF-8 文本 } */
export function createZip(files: Record<string, string>): Buffer {
  const entries: ZipEntry[] = Object.entries(files).map(([name, content]) => {
    const data = Buffer.from(content, 'utf8')
    // 文本用 deflate 压缩，减小体积；crc 用原始数据
    const compressed = deflateRawSync(data)
    return { name, data, crc: crc32(data), compressed, method: 8 }
  })

  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)       // version needed
    local.writeUInt16LE(0x0800, 6)   // UTF-8 flag
    local.writeUInt16LE(e.method, 8)
    local.writeUInt16LE(0, 10)       // time
    local.writeUInt16LE(0, 12)       // date
    local.writeUInt32LE(e.crc, 14)
    local.writeUInt32LE(e.compressed.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, e.compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(e.method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(e.crc, 16)
    central.writeUInt32LE(e.compressed.length, 20)
    central.writeUInt32LE(e.data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + e.compressed.length
  }

  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuf, end])
}

/** 解包：返回 { 路径 -> UTF-8 文本 } */
export function readZip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  // 找 EOCD
  let eocd = -1
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('备份文件不是有效的 ZIP')
  const count = buf.readUInt16LE(eocd + 10)
  let pos = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('备份文件结构损坏')
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8')

    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const comp = buf.slice(dataStart, dataStart + compSize)
    const data = method === 8 ? inflateRawSync(comp) : Buffer.from(comp)
    out[name] = data.toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen
  }
  return out
}
