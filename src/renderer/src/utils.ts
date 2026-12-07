/**
 * @file utils.ts
 * @description 通用工具函数集：B 站数据清洗与转换、曲目元数据解析，以及时间、封面、歌词格式化。
 * @dependencies ../../bridge/types（LyricData / SubtitleItem / Track / TrackMeta）
 * @usedBy App.tsx、useAudio.ts、TrackMetaModal、TrackCollectionList、LibraryView / SearchView / ProfileView 等
 * @note normalizeCover 统一升级为 https 以规避 file:// 混合内容拦截；resolveTrackMeta 优先元数据覆盖，否则回落 B 站原始标题 / UP 主。
 */
import type { LyricData, SubtitleItem, Track, TrackMeta } from '../../bridge/types'

/** 去掉 B 站数据里混进来的 HTML 高亮标签 */
export function stripHtml(raw: string): string {
  return (raw ?? '').replace(/<[^>]+>/g, '').trim()
}

/**
 * 取得用于显示的曲目信息：优先用曲库自动匹配或用户手动修改的元数据，
 * 否则回退到 B 站原始标题 / UP 主
 */
export function resolveTrackMeta(
  track: Track | undefined,
  overrides: Record<string, TrackMeta>,
): { title: string; artist: string; cover: string } {
  if (!track) return { title: '', artist: '', cover: '' }
  const o = overrides[track.id]
  return {
    title: o?.title || stripHtml(track.title),
    artist: o?.artist ?? stripHtml(track.artist),
    // 用 || 兜底：手动填写时可能留下空串，此时应回退到 B 站原封面而不是显示空白
    cover: o?.cover || track.cover || '',
  }
}

/** 秒数格式化为 mm:ss */
export function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return '0:00'
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

/** 播放量格式化 */
export function formatPlayCount(count: number): string {
  if (count >= 10000) return `${(count / 10000).toFixed(1)}万`
  if (count >= 1000) return `${(count / 1000).toFixed(1)}千`
  return String(count)
}

/** 时长字符串 "mm:ss" 转秒 */
export function durationToSeconds(duration: string): number {
  const parts = duration.split(':').map(Number)
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

/**
 * 规范化 B 站图片地址。
 * 搜索结果用 pic、收藏夹 / 合集内容用 cover，历史接口还有 first_frame。
 * 之前只读 pic，导致收藏夹与合集列表的封面全部是「https:」空地址而显示破图。
 */
export function normalizeCover(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const v = raw.trim()
  // B 站 CDN 同时支持 http/https；统一升级，避免 file:// 页面下的混合内容拦截
  if (v.startsWith('http://')) return `https://${v.slice(7)}`
  if (v.startsWith('https://')) return v
  if (v.startsWith('//')) return `https:${v}`
  if (v.startsWith('data:')) return v
  return `https://${v.replace(/^\/+/, '')}`
}

/** B 站数据项转 Track（兼容搜索结果、收藏夹、合集、稍后再看、动态流） */
export function toTrack(item: any, page = 1, cid?: number): any {
  return {
    id: `${item.bvid}:${cid ?? item.cid ?? 0}`,
    bvid: item.bvid,
    cid: cid ?? item.cid ?? 0,
    title: stripHtml(item.title ?? ''),
    artist: stripHtml(item.author ?? item.owner?.name ?? item.upper?.name ?? ''),
    cover: normalizeCover(
      item.pic ?? item.cover ?? item.first_frame ?? item.thumbnail ?? item.face ?? '',
    ),
    duration: typeof item.duration === 'string' ? durationToSeconds(item.duration) : item.duration ?? 0,
    page,
    mid: item.mid ?? item.owner?.mid,
    videos: Number(item.videos ?? 0),
  }
}

/** 生成唯一 id */
export function uid(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/** 把 B 站字幕转换成可逐行高亮的歌词数据（曲库匹配不到歌词时兜底） */
export function subtitlesToLyrics(subs: SubtitleItem[]): LyricData {
  const sorted = [...subs]
    .filter((s) => s.content?.trim())
    .sort((a, b) => a.from - b.from)
  const lines = sorted.map((s, i) => ({
    time: s.from,
    endTime: s.to || sorted[i + 1]?.from || s.from + 5,
    text: s.content.trim(),
  }))
  return { lines, source: 'bilibili', offset: 0 }
}

/** HTML 转义 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  )
}
