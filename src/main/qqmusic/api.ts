/**
 * QQ 音乐歌单导入
 * 移植自 BBSound 的 externalPlaylistService + qqMusicApi：
 * 1. 解析 QQ 音乐歌单链接 / id
 * 2. 拉取歌单曲目（标题、歌手、专辑、时长、封面）
 * 3. 直接用 QQ 歌名搜 B 站，黑名单分区 + 20 秒时长差过滤，取第一个命中
 * 4. 命中后取详情/分P，组装成桌面端可直接播放的 Track
 *
 * @file api.ts
 * @description QQ 音乐歌单导入：解析歌单链接、拉取曲目、逐曲自动预匹配 B 站视频，并提供手动搜选视频 / 组装可播放 Track 的能力
 * @dependencies ../../bridge/types、../bilibili/api、../utils/httpFetch、../system/logger
 * @usedBy ipc.ts（QQ_REQUEST 的 parsePlaylistInput / importPlaylist / cancelImport 通道）
 * @note 导入结果保留全部曲目（未命中行 track=null）交给渲染层手动选；自动与手动搜索都只用 QQ 歌名，skipCookie 避免个性化干扰，每曲间隔 1.2 秒防风控，可用 cancelQQImport 取消
 */
import type {
  QQImportProgress, QQImportResult, QQImportedItem, SearchVideo, Track,
} from '../../bridge/types'
import * as bili from '../bilibili/api'
import { httpFetch } from '../utils/httpFetch'
import { logger } from '../system/logger'

/** B 站搜索结果分区黑名单：音MAD / 现场 / 翻唱 / 科普 / 运动 */
const BLACKLIST_ZONES = new Set(['26', '29', '31', '201', '238'])
/** 防风控间隔：每首歌之间等 1.2 秒（与 BBSound 一致） */
const MIN_DELAY = 1200

/** QQ 歌单里的一首曲目：标题 / 歌手 / 专辑 / 时长 / 封面 / mid 等 */
interface QQExternalTrack {
  title: string
  artists: string[]
  album: string
  durationMs: number
  cover: string
  translatedTitle?: string
  /** QQ 歌曲 mid：写进 match_* 的 song_id，并按它精确取 QQ 歌词 */
  songId: string
}

let cancelled = false

/** 取消正在进行的 QQ 歌单导入：置取消标记，逐曲循环检测到后立即停止 */
export function cancelQQImport(): void {
  cancelled = true
}

/** 简单延时：逐曲导入之间间隔，防 B 站风控 */
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 去除 QQ 返回文本里的 HTML 标签并 trim */
const stripHtml = (raw: string): string => (raw ?? '').replace(/<[^>]+>/g, '').trim()
/** 封面 URL 升级为 https，规避 file:// 混合内容拦截 */
const normalizeCover = (raw: string): string => (raw ?? '').replace(/^http:/, 'https:')

/** 解析 B 站搜索接口的时长（"4:32" / "1:02:33" / 秒数） */
function parseDurationSeconds(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0
  const parts = String(raw ?? '').trim().split(':').map(Number)
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0
  return parts.reduce((sum, n) => sum * 60 + n, 0)
}

/**
 * 识别 QQ 音乐歌单链接或纯数字歌单 id。
 * 支持：y.qq.com/n/ryqq/playlist/123、c.y.qq.com/...?id=123、music.qq.com/...?id=123、裸 id。
 */
export function parseQQPlaylistInput(input: string): string | null {
  const text = (input ?? '').trim()
  if (!text) return null
  if (/qq\.com/i.test(text)) {
    const match = /[?&]id=(\d+)/.exec(text)
      ?? /\/playlist\/(\d+)/.exec(text)
      ?? /(?:^|\/)(\d{6,})(?:\D|$)/.exec(text)
    return match?.[1] ?? null
  }
  return /^\d{6,}$/.test(text) ? text : null
}

/** 拉取 QQ 音乐歌单原始曲目 */
async function fetchQQPlaylist(id: string): Promise<{ name: string; tracks: QQExternalTrack[] }> {
  const params = new URLSearchParams({
    id,
    format: 'json',
    newsong: '1',
    platform: 'jqspaframe.json',
  })
  const url = `https://c.y.qq.com/v8/fcg-bin/fcg_v8_playlist_cp.fcg?${params.toString()}`
  const res = await httpFetch(url, {
    headers: {
      Referer: 'http://y.qq.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/115.0',
    },
  })
  if (!res.ok) throw new Error(`QQ 音乐歌单请求失败：${res.status}`)
  const json = await res.json() as any
  const playlist = json?.data?.cdlist?.[0]
  if (!playlist) throw new Error('没有找到该 QQ 音乐歌单，或歌单已失效')

  const tracks: QQExternalTrack[] = (playlist.songlist ?? [])
    .map((song: any) => ({
      title: String(song.name ?? ''),
      artists: (song.singer ?? [])
        .map((singer: any) => String(singer.name ?? '').trim())
        .filter(Boolean),
      album: String(song.album?.name ?? ''),
      durationMs: Number(song.interval ?? 0) * 1000,
      cover: song.album?.mid
        ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${song.album.mid}.jpg`
        : '',
      translatedTitle: song.subtitle ? String(song.subtitle) : undefined,
      songId: String(song.mid ?? ''),
    }))
    .filter((song: QQExternalTrack) => song.title)
  return { name: String(playlist.dissname ?? 'QQ 音乐歌单'), tracks }
}

/** 黑名单分区 + 时长差 20 秒内，取第一个 B 站搜索结果 */
function findBestVideo(results: SearchVideo[], targetSeconds: number): SearchVideo | null {
  for (const video of results ?? []) {
    if (!video?.bvid) continue
    if (BLACKLIST_ZONES.has(String((video as SearchVideo & { typeid?: unknown }).typeid ?? ''))) continue
    const duration = parseDurationSeconds(video.duration)
    if (Math.abs(duration - targetSeconds) > 20) continue
    return video
  }
  return null
}

/** 把 B 站搜索结果转成桌面端可播放曲目；多 P 时选时长最接近的那一 P */
async function toPlayableTrack(video: SearchVideo, targetSeconds: number): Promise<Track | null> {
  const details = await bili.getVideoDetails(video.bvid)
  const pages = await bili.getPageList(video.bvid).catch(() => [])
  let page = pages[0]
  if (pages.length > 1) {
    page = pages.reduce((best, item) => {
      const diff = Math.abs(Number(item.duration ?? 0) - targetSeconds)
      const bestDiff = Math.abs(Number(best.duration ?? 0) - targetSeconds)
      return diff < bestDiff ? item : best
    }, pages[0])
  }
  const cid = Number(page?.cid ?? details?.cid ?? 0)
  if (!cid) return null
  return {
    id: `${video.bvid}:${cid}`,
    bvid: video.bvid,
    cid,
    title: pages.length > 1 && page?.part
      ? stripHtml(page.part)
      : stripHtml(String(details?.title ?? video.title ?? '')),
    artist: stripHtml(String(details?.owner?.name ?? video.author ?? '')),
    cover: normalizeCover(String(page?.first_frame ?? details?.pic ?? video.pic ?? '')),
    duration: Number(page?.duration ?? details?.duration ?? parseDurationSeconds(video.duration)) || 0,
    page: Number(page?.page ?? 1),
    mid: Number(details?.owner?.mid ?? video.mid ?? 0),
  }
}

/**
 * 导入 QQ 音乐歌单并逐曲匹配 B 站。
 * onProgress 由 IPC 层转发给渲染窗口，便于展示「done/total」。
 */
export async function importQQPlaylist(
  input: string,
  onProgress: (progress: QQImportProgress) => void,
): Promise<QQImportResult> {
  const id = parseQQPlaylistInput(input)
  if (!id) throw new Error('无法识别 QQ 音乐歌单链接，请检查是否粘贴完整')

  cancelled = false
  const { name, tracks } = await fetchQQPlaylist(id)
  if (!tracks.length) throw new Error('该 QQ 音乐歌单里没有曲目')

  const items: QQImportedItem[] = []
  let failed = 0
  for (let i = 0; i < tracks.length; i += 1) {
    if (cancelled) break
    if (i > 0) await wait(MIN_DELAY)
    if (cancelled) break

    const song = tracks[i]
    const targetSeconds = song.durationMs / 1000
    /** 每条 QQ 曲目都保留一行，未命中的 track 留空，交给渲染层手动匹配 */
    const row: QQImportedItem = {
      track: null,
      qq: {
        title: song.title,
        artist: song.artists.join(' / '),
        cover: song.cover,
        duration: Math.round(targetSeconds),
        songId: song.songId,
      },
      matchedBy: 'auto',
    }
    try {
      // 直接搜歌名：不拼译名 / 歌手，避免长关键词把 B 站结果带偏
      const keyword = song.title.trim()
      // skipCookie：搜索个性化会干扰匹配准确度（与 BBSound 一致）
      const search = await bili.searchVideos(keyword, 1, { skipCookie: true })
      const matchedVideo = findBestVideo(search.result ?? [], targetSeconds)
      if (matchedVideo) row.track = await toPlayableTrack(matchedVideo, targetSeconds)
    } catch (error) {
      logger.warn('qq playlist match failed', { title: song.title, error: String(error) })
    }
    if (!row.track) failed += 1
    items.push(row)
    onProgress({
      total: tracks.length,
      done: i + 1,
      matched: items.length - failed,
      failed,
      status: row.track ? '已匹配' : '未找到',
    })
  }

  return { name, total: tracks.length, items, unmatched: failed, cancelled }
}

/**
 * 手动匹配：按用户输入的关键词搜 B 站（无 Cookie，避免个性化干扰）。
 * 返回搜索结果给渲染层列表展示，用户点选后调用 resolveQQVideo 组装可播放曲目。
 */
export async function searchQQVideos(keyword: string): Promise<SearchVideo[]> {
  const text = (keyword ?? '').trim()
  if (!text) return []
  const search = await bili.searchVideos(text, 1, { skipCookie: true })
  return (search.result ?? []).filter((v) => v?.bvid)
}

/** 手动匹配：把用户点选的 B 站视频按 QQ 曲目时长选 P，组装成可播放 Track */
export async function resolveQQVideo(video: SearchVideo, targetSeconds: number): Promise<Track | null> {
  return toPlayableTrack(video, Math.max(0, Number(targetSeconds) || 0))
}
