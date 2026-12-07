/**
 * lyrics 表唯一业务负责人：初始化、两槽写入、槽位切换、清除与读取。
 * B 站字幕只写 bl_*；QQ / 网易云 / 酷狗 / 手动歌词只写 source_*。
 *
 * @file lyricsService.ts
 * @description 统一歌词业务入口，集中任务去重、槽位校验与异步结果防覆盖；入库抓字幕 + 播放补抓统一在此
 * @dependencies ../db, ../../bilibili/api, ../../bilibili/lyrics, ../../../bridge/types
 * @usedBy ipc.ts、songService、renderer 经 IPC 的歌词保存 / 选择 / 清除 / 播放补抓
 * @note 歌词修改不刷新 song_cache；切换 priority 前必须确认对应槽位有有效内容；播放补抓只写 bl_*、每会话每曲最多一次
 */
import type { LyricData, MetaCandidate, SubtitleItem } from '../../../bridge/types'
import {
  clearLyrics, deactivateLyrics, ensureLyrics, getLyricsBySource, getMusicRow,
  listLyrics, pickLyricsDetailed, platformSongUrl,
  saveLyrics, selectLyricsSource,
} from '../db'
import * as bili from '../../bilibili/api'
import { getLyricsByCandidate } from '../../bilibili/lyrics'

/** 同一业务 / 同一 CID 同时只跑一个任务；完成后清除，失败允许后续重试 */
const tasks = new Map<string, Promise<unknown>>()

/** 本会话已尝试播放补抓的曲目：无论成功失败都不再重试，避免历史缺字幕曲目每次播放都打字幕接口 */
const playbackAttempted = new Set<string>()

/** 按 key 复用同一 Promise，避免同一曲目的并发歌词请求重复执行 / 相互覆盖 */
function dedupe<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = tasks.get(key) as Promise<T> | undefined
  if (existing) return existing
  const running = task().finally(() => { tasks.delete(key) })
  tasks.set(key, running)
  return running
}

/** B 站字幕条目 → 可逐行高亮的歌词（渲染层仅做展示转换，不写库） */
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

/** 歌词业务门面：确保字幕 / 保存 / 选择 / 清除 / 读取，全部集中到 lyrics 表 */
export const lyricsService = {
  /** 歌曲入库后确保 lyrics 空行存在，已存在不动 */
  ensure(musicId: string): void {
    if (musicId) ensureLyrics(musicId)
  },

  /** B 站字幕写 bl_*；只有用户明确指定字幕时才激活字幕槽 */
  saveBili(musicId: string, lyric: LyricData, manual = false): void {
    if (!musicId || !lyric?.lines?.length) return
    saveLyrics(musicId, 'bilibili_subtitle', lyric, manual)
  },

  /** 平台 / 搜索 / 手动歌词写 source_*，固定激活平台槽（priority=2） */
  saveSource(
    musicId: string,
    lyric: LyricData,
    opts: { source?: string; confidence?: number; songId?: string; sourceUrl?: string; manual?: boolean } = {},
  ): void {
    if (!musicId || !lyric?.lines?.length) return
    saveLyrics(
      musicId,
      opts.source || 'search',
      lyric,
      Boolean(opts.manual),
      '',
      opts.confidence,
      opts.songId ?? '',
      opts.sourceUrl ?? '',
    )
  },

  /** 信息选择里明确选中的歌词源：None 只取消生效，不删除内容 */
  select(musicId: string, source: string): void {
    if (!musicId) return
    if (!source || source.toLowerCase() === 'none') {
      deactivateLyrics(musicId)
      return
    }
    selectLyricsSource(musicId, source)
  },

  clear(musicId: string): void {
    if (musicId) clearLyrics(musicId)
  },

  getActive(musicId: string) {
    return musicId ? pickLyricsDetailed(musicId) : undefined
  },

  list(musicId: string) {
    return musicId ? listLyrics(musicId) : []
  },

  getBySource(musicId: string, source: string) {
    return musicId ? getLyricsBySource(musicId, source) : undefined
  },

  /** 匹配采纳后按 songId 精确取词；旧请求返回时核对 matched_at，防止覆盖新匹配 */
  persistCandidate(musicId: string, candidate: MetaCandidate): Promise<void> {
    if (!musicId || !candidate?.songId) return Promise.resolve()
    const before = getMusicRow(musicId)
    const key = `candidate:${musicId}:${candidate.source}:${candidate.songId}`
    return dedupe(key, async () => {
      try {
        const lyric = await getLyricsByCandidate(candidate)
        if (!lyric?.lines?.length) return
        const after = getMusicRow(musicId)
        if (!after || after.matched_at !== before?.matched_at) return
        const platform = ['qq', 'netease', 'kugou'].includes(String(candidate.source))
          ? String(candidate.source) : 'search'
        this.saveSource(musicId, lyric, {
          source: platform,
          confidence: 0.95,
          songId: candidate.songId,
          sourceUrl: platformSongUrl(platform, candidate.songId),
        })
      } catch {
        // 取词失败不影响匹配结果本身
      }
    })
  },

  /** music 入库即抓 B 站字幕：抓不到保持 None；同一 CID 只跑一个任务 */
  ensureBiliSubtitlesForTrack(track: { id: string; bvid: string; cid: number }): void {
    if (!track?.bvid || !track?.cid) return
    const id = track.id || `${track.bvid}:${track.cid}`
    void dedupe(`subtitle:${id}`, async () => {
      try {
        const subs = await bili.getSubtitles(track.bvid, track.cid)
        if (subs.length) this.saveBili(id, subtitlesToLyrics(subs))
      } catch {
        // 字幕可选
      }
    })
  },

  /**
   * 播放阶段补抓 B 站字幕：仅当库里 bl_* 仍是 None（入库那次没抓到）时执行。
   * 抓到只写 bl_* 槽（manual=false：已有生效平台歌词时保持 priority=2，不抢用户选的歌词），
   * 并把歌词返回给播放流程展示；抓不到 / 失败静默返回 null。
   * 每会话每曲最多尝试一次（playbackAttempted 守卫），避免历史缺字幕曲目每次切歌都重复请求。
   */
  async ensureBiliSubtitlesForPlayback(track: { id: string; bvid: string; cid: number }): Promise<LyricData | null> {
    if (!track?.bvid || !track?.cid) return null
    const id = track.id || `${track.bvid}:${track.cid}`
    // bl_* 已有字幕就不抓：getLyricsBySource 在 None 时返回 undefined
    if (getLyricsBySource(id, 'bilibili_subtitle')?.lyric?.lines?.length) return null
    // 本会话已尝试过（无论成功失败）不再重试：失败多为视频无字幕 / 未登录 / 风控
    if (playbackAttempted.has(id)) return null
    playbackAttempted.add(id)
    return dedupe(`subtitle:playback:${id}`, async () => {
      try {
        const subs = await bili.getSubtitles(track.bvid, track.cid)
        if (!subs.length) return null
        const lyric = subtitlesToLyrics(subs)
        // manual=false：已有生效平台歌词时保持 priority=2，不抢生效槽
        saveLyrics(id, 'bilibili_subtitle', lyric, false)
        return lyric
      } catch {
        // 字幕可选：网络失败 / 未登录 / 风控都静默，下次启动应用再试
        return null
      }
    })
  },
}
