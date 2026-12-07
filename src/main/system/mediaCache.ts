/**
 * 媒体缓存：只缓存「重要封面 + 已播放过的音源」，与 bbsound.db / settings.json 分开。
 * 目录：cache/media/audio、cache/media/covers。上限由设置项 cacheSizeMB 控制（0~5120MB，0=关闭）。
 * 音源通过本地 HTTP 服务提供，支持 Range，浏览器可边下边播；容量超出后按最旧文件淘汰。
 *
 * @file mediaCache.ts
 * @description 实现重要封面与已播放音源的本地磁盘缓存，并经 127.0.0.1 本地 HTTP 服务提供支持 Range 的音源
 * @dependencies node:crypto、node:fs、node:http、node:net、node:path、node:stream、node:stream/promises、../../bridge/types（CacheStats）、../utils/config、../utils/cacheDir、../data/settingsFile、./logger
 * @usedBy index.ts（启动本地服务）、ipc.ts（CACHE_* 通道与音源地址获取）
 * @note 服务仅监听 127.0.0.1；容量由设置项 cacheSizeMB 控制（0=关闭），超出按最旧文件淘汰；音源缓存 key 与 ipc.ts 的 streamCache 保持一致
 */
import { createHash } from 'node:crypto'
import {
  createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync,
  readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { CacheStats } from '../../bridge/types'
import { config } from '../utils/config'
import { getCacheDir } from '../utils/cacheDir'
import { settingsFileStore } from '../data/settingsFile'
import { logger } from './logger'

const MAX_CACHE_MB = 5120
const audioDir = () => join(getCacheDir(), 'media', 'audio')
const coverDir = () => join(getCacheDir(), 'media', 'covers')

let server: Server | null = null
let port = 0
/** 正在下载中的缓存 key 集合，防止同一资源并发下载写坏文件 */
const downloading = new Set<string>()

/** 把缓存 key（音源地址 / 封面地址）哈希为安全文件名，取 sha256 前 24 位 */
function hash(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 24)
}

/** 把设置项 cacheSizeMB 转成字节上限：<=0 视为关闭（返回 0），并夹到 5120MB */
function limitBytes(): number {
  const mb = Number(settingsFileStore.getSettings().cacheSizeMB ?? 0)
  if (!Number.isFinite(mb) || mb <= 0) return 0
  return Math.min(MAX_CACHE_MB, mb) * 1024 * 1024
}

/** 确保 audio / covers 两个缓存目录存在 */
function ensureDirs(): void {
  mkdirSync(audioDir(), { recursive: true })
  mkdirSync(coverDir(), { recursive: true })
}

/** 下载缓存资源时用的请求头：带 Referer / Origin / UA，避免 B 站 403 */
function headerOptions(): Record<string, string> {
  return {
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    'User-Agent': config.userAgent,
  }
}

/** 启动本地静态服务：仅监听 127.0.0.1，不对外暴露 */
export function startMediaCacheServer(): void {
  ensureDirs()
  if (server) return
  server = createServer((req, res) => {
    const match = req.url?.match(/^\/audio\/([a-f0-9]{24})$/)
    const file = match ? join(audioDir(), `${match[1]}.m4a`) : ''
    if (!file || !existsSync(file)) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const size = statSync(file).size
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Type', 'audio/mp4')
    const range = req.headers.range
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/)
      const start = m ? Math.min(Number(m[1]), size - 1) : 0
      const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` })
        res.end()
        return
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
      })
      createReadStream(file, { start, end }).pipe(res)
    } else {
      res.writeHead(200, { 'Content-Length': size })
      createReadStream(file).pipe(res)
    }
  })
  server.listen(0, '127.0.0.1', () => {
    port = (server?.address() as AddressInfo | null)?.port ?? 0
  })
  server.on('error', (err) => logger.warn('media cache server error', { message: err.message }))
}

/** 缓存命中时返回本地地址；未缓存返回 null（调用方继续用 B 站原始地址） */
export function getAudioCacheUrl(key: string): string | null {
  if (!limitBytes() || !port) return null
  const file = join(audioDir(), `${hash(key)}.m4a`)
  if (!existsSync(file)) return null
  return `http://127.0.0.1:${port}/audio/${hash(key)}`
}

/** 列出缓存目录下所有文件的路径 / 大小 / 修改时间，供容量淘汰按最旧排序 */
function fileList(dir: string): { path: string; size: number; mtime: number }[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    try {
      const st = statSync(path)
      if (!st.isFile()) return []
      return [{ path, size: st.size, mtime: st.mtimeMs }]
    } catch {
      return []
    }
  })
}

/** 超出上限时按最旧文件淘汰，直到低于上限 */
function enforceLimit(): void {
  const limit = limitBytes()
  if (!limit) return
  const all = [...fileList(audioDir()), ...fileList(coverDir())]
  let total = all.reduce((n, f) => n + f.size, 0)
  if (total <= limit) return
  all.sort((a, b) => a.mtime - b.mtime)
  for (const f of all) {
    if (total <= limit) break
    try { unlinkSync(f.path); total -= f.size } catch { /* 占用中，跳过 */ }
  }
}

/** 首次播放时后台把音源写进缓存；下次播放直接走本地地址 */
export async function cacheAudioFromUrl(key: string, url: string): Promise<void> {
  if (!limitBytes() || !/^https?:\/\//.test(url)) return
  const file = join(audioDir(), `${hash(key)}.m4a`)
  if (existsSync(file) || downloading.has(key)) return
  downloading.add(key)
  const tmp = `${file}.${Date.now()}.tmp`
  try {
    const res = await fetch(url, { headers: headerOptions() })
    if (!res.ok || !res.body) return
    ensureDirs()
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(tmp))
    if (statSync(tmp).size < 4096) {
      unlinkSync(tmp)
      return
    }
    renameSync(tmp, file)
    enforceLimit()
  } catch (error) {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* ignore */ }
    logger.warn('audio cache failed', { message: error instanceof Error ? error.message : String(error) })
  } finally {
    downloading.delete(key)
  }
}

/** 重要封面（当前播放 / 匹配封面）按需落盘；返回 data URL 给渲染层 */
export async function getCachedCover(url: string): Promise<string | null> {
  if (!limitBytes() || !/^https?:\/\//.test(url)) return null
  const file = join(coverDir(), `${hash(url)}.img`)
  try {
    if (!existsSync(file)) {
      const res = await fetch(url, { headers: headerOptions() })
      if (!res.ok || !res.body) return null
      const bytes = Buffer.from(await res.arrayBuffer())
      if (bytes.length < 64 || bytes.length > 5 * 1024 * 1024) return null
      ensureDirs()
      const tmp = `${file}.${Date.now()}.tmp`
      writeFileSync(tmp, bytes)
      renameSync(tmp, file)
      enforceLimit()
    }
    const mime = readFileSync(file).slice(0, 12).toString('binary').includes('PNG') ? 'image/png' : 'image/jpeg'
    return `data:${mime};base64,${readFileSync(file).toString('base64')}`
  } catch (error) {
    logger.warn('cover cache failed', { message: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** 统计缓存占用（文件数 / 字节数 / 上限），供设置页展示 */
export function getCacheStats(): CacheStats {
  // 调低上限后立刻按新上限淘汰旧文件，不必等下一次下载
  enforceLimit()
  const audios = fileList(audioDir())
  const covers = fileList(coverDir())
  const audioBytes = audios.reduce((n, f) => n + f.size, 0)
  const coverBytes = covers.reduce((n, f) => n + f.size, 0)
  return {
    audioBytes, coverBytes, totalBytes: audioBytes + coverBytes,
    limitBytes: limitBytes(), audioFiles: audios.length, coverFiles: covers.length,
  }
}

/** 清空自定义媒体缓存，不影响应用数据 */
export function clearMediaCache(): void {
  for (const dir of [audioDir(), coverDir()]) {
    for (const f of fileList(dir)) {
      try { unlinkSync(f.path) } catch { /* ignore */ }
    }
  }
}
