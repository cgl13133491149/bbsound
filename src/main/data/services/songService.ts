/**
 * music 表唯一业务负责人：歌曲准备、标题清洗调度、匹配采纳 / 待确认 / 清除 / 人工确认。
 * 所有加入入口（搜索、导入、歌单、队列）必须统一调用 ensureSong。
 *
 * @file songService.ts
 * @description 统一歌曲业务编排，集中匹配判定、任务去重、手动确认保护与详情组装
 * @dependencies ../../bilibili/api、../../bilibili/lyrics、../db、../store、../matchEngine、../matchScoring、./songCacheService、./lyricsService、../../../bridge/types
 * @usedBy ipc.ts、playlistService、renderer 经 IPC 的歌曲 / 匹配请求
 * @note 网络请求在数据库写入之外执行；同一 CID 的 ensureSong / 匹配任务复用同一 Promise；人工确认结果不被自动匹配覆盖；
 *       再次加入歌单/队列时 song_cache 的生效展示信息优先复用（不受自动匹配开关影响）
 */
import type {
  InfoSelectionInput, MatchDetail, MatchScoreInfo, MetaCandidate, Track, TrackMeta,
} from '../../../bridge/types'
import {
  DEFAULT_CLEAN_TITLE_MIN_CONFIDENCE, DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD, DEFAULT_MATCH_PENDING_THRESHOLD,
} from '../../../bridge/types'
import * as bili from '../../bilibili/api'
import {
  clearMatchCache, getMatchCacheSize, isNoOpMatch, matchTrackMetaOutcome,
} from '../../bilibili/lyrics'
import { extractSongInfoDetailed } from '../matchEngine'
import { cleanCapOf, confidenceLabel } from '../matchScoring'
import {
  correctBiliRaw, listSuspiciousRawTitles, parseJson, platformSongUrl, refreshAllCleaning,
} from '../db'
import { localStore } from '../store'
import { songCacheService } from './songCacheService'
import { lyricsService } from './lyricsService'

const MAX_SINGLE_TRACK_SEC = 7200

const tasks = new Map<string, Promise<unknown>>()
function dedupe<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = tasks.get(key) as Promise<T> | undefined
  if (existing) return existing
  const running = task().finally(() => { tasks.delete(key) })
  tasks.set(key, running)
  return running
}

function musicIdOf(track: Track, cid: number): string {
  // cid 是唯一真相：有真实 cid 就用 bvid:cid 重建，避免 bvid:0 旧 id 污染下游写入
  return cid ? `${track.bvid}:${cid}` : (track.id || track.bvid)
}

/** 搜索词选择：高置信清洗结果优先，低置信仍用 B 站原始标题 */
function matchSearchTitle(track: Track, row: any): string {
  const confidence = Number(row?.clean_confidence) || 0
  const cleaned = String(row?.cleaned_title ?? '').trim()
  return confidence >= DEFAULT_CLEAN_TITLE_MIN_CONFIDENCE && cleaned ? cleaned : String(track.title ?? '')
}

/**
 * 收藏夹 / 动态流可能缺 cid：按 bvid 取第一页补齐后再进入统一链路。
 * 必须同时用该 P 的 part / first_frame / duration 覆盖「视频总标题 / 合集封面 / 总时长」，
 * 否则首入库会把合集名写成第一首歌的 bl_title。
 */
async function resolveTrack(track: Track): Promise<Track> {
  if (track?.cid) return track
  if (!track?.bvid) throw new Error('缺少 bvid，无法准备歌曲')
  const pages = await bili.getPageList(track.bvid).catch(() => [])
  const first = pages.find((p) => p?.cid) ?? pages[0]
  if (!first?.cid) throw new Error('无法获取视频分 P，请稍后重试')
  return {
    ...track,
    cid: first.cid,
    id: `${track.bvid}:${first.cid}`,
    page: track.page ?? first.page ?? 1,
    title: String(first.part ?? '').trim() || track.title,
    cover: String(first.first_frame ?? '').trim() || track.cover,
    duration: Number(first.duration ?? 0) || track.duration,
  }
}

/** 合集 total duration 误写时按 bvid+cid 回源修正，值相同不写库 */
async function resolveTrackDurationSec(
  musicId: string, bvid: string, cid: number, raw: number,
): Promise<number | null> {
  const value = Number(raw) || 0
  if (value > 0 && value <= MAX_SINGLE_TRACK_SEC) return value
  const one = await bili.getPageDuration(bvid, cid)
  if (one && one > 0) {
    localStore.fixDuration(musicId, one)
    return one
  }
  return value > 0 ? value : null
}

/** 匹配评估：只负责拿候选 + 打分，是否落库由调用方按规则决定 */
async function evaluate(
  id: string, title: string, artist: string, duration: number,
): Promise<{
  outcome: Awaited<ReturnType<typeof matchTrackMetaOutcome>>
  confidence: number
  adopt: number
  pending: number
}> {
  const outcome = await matchTrackMetaOutcome(title, artist, false, duration)
  const settings = localStore.getSettings()
  return {
    outcome,
    confidence: outcome.score?.score ?? 0,
    adopt: settings.matchAutoAdoptThreshold ?? DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
    pending: settings.matchPendingThreshold ?? DEFAULT_MATCH_PENDING_THRESHOLD,
  }
}

/** 自动匹配 / 强制重匹配 / 批量重匹配共用的采纳动作 */
async function admitCandidate(
  id: string, candidate: MetaCandidate, score?: MatchScoreInfo, sourceTrack?: Track,
): Promise<void> {
  localStore.saveMatchResult(id, candidate, sourceTrack, score)
  songCacheService.refresh(id)
  await lyricsService.persistCandidate(id, candidate)
}

/** 组装「匹配信息详情」：只返回人类可读的来源文案，不暴露内部状态列 */
export function buildMatchDetail(musicId: string): MatchDetail | null {
  const row0 = localStore.getMusicRow(musicId)
  if (!row0) return null
  const bvid = musicId.split(':')[0] || musicId
  const cid = Number(musicId.split(':')[1] ?? 0) || 0
  // 详情是同步返回，时长修正只在后台做，不阻塞本次展示
  void bili.getPageDuration(bvid, cid).then((one) => {
    if (one && one > 0) localStore.fixDuration(musicId, one)
  }).catch(() => {})
  const row = row0
  const settings = localStore.getSettings()
  const originalTitle = String(row.title || '')
  const originalArtist = String(row.artist || '')
  const originalCover = String(row.cover || '')
  const cleanInfo = extractSongInfoDetailed(originalTitle)
  const cleanCap = cleanCapOf(cleanInfo.confidence)
  const platform = String(row.match_source || '').toLowerCase()
  const validMatch = (row.match_status === 2 || row.match_status === 3)
    && localStore.isValidMatchSource(platform)
  const score = validMatch ? ((row.score as MatchScoreInfo | undefined) ?? null) : null
  const matchConfidence = validMatch ? (score?.score ?? 0) : 0
  const cleanConfidence = Number(row.clean_confidence) || 0
  const lyric = localStore.pickLyricsDetailed(musicId)
  const page = row.page || 1
  const storedCoverSource = String(row.cover_source || '')
  const storedCoverUrl = String(row.cover_source_url || '')
  const storedLyricsSource = String(lyric?.source || '')
  const storedLyricsUrl = String(lyric?.sourceUrl || '')
  const sourceName = (p: string): string => p === 'qq' ? 'QQ音乐'
    : p === 'netease' ? '网易云音乐' : p === 'kugou' ? '酷狗音乐'
        : p === 'bilibili' ? 'B站视频' : p === 'bilibili_subtitle' ? 'bilibili字幕'
          : p === 'search' ? '曲库搜索' : p
  const coverFirst = settings.myPlaylistMatchCoverFirst !== false
  const coverFromMatch = ['qq', 'netease', 'kugou'].includes(storedCoverSource)
    && Boolean(row.match_cover) && coverFirst
  const effectiveCover = String((coverFromMatch ? row.match_cover : row.cover) || '')
  const storedSongId = String(row.song_id || '')
  const songId = validMatch ? storedSongId : ''
  const videoUrl = bvid
    ? `https://www.bilibili.com/video/${bvid}${page > 1 ? `?p=${page}` : ''}` : ''
  const platformUrl = platformSongUrl(storedCoverSource || platform, storedSongId)
  const matchSourceLabel = !validMatch ? '未匹配'
    : (sourceName(platform) || String(row.match_source || '未知来源'))
  const coverSourceLabel = !effectiveCover ? '无'
    : coverFromMatch
      ? `${sourceName(storedCoverSource)} - ${storedCoverUrl || platformUrl || effectiveCover}`
      : `${page > 1 ? 'B 站合集 / 视频原始封面' : 'B 站视频'} - ${videoUrl || storedCoverUrl || effectiveCover}`
  const used = row.used_title || row.used_artist
    ? { title: String(row.used_title || ''), artist: String(row.used_artist || '') } : null
  const lyricsSourceLabel = storedLyricsSource
    ? `${storedLyricsSource === 'bilibili' ? 'bilibili字幕' : sourceName(storedLyricsSource)}`
      + `${storedLyricsUrl ? ` - ${storedLyricsUrl}` : ''}` : ''
  return {
    musicId, bvid, cid, page, used,
    effective: {
      title: used?.title || String((validMatch ? row.match_title : null) || originalTitle),
      artist: used?.artist || String((validMatch ? row.match_artist : null) || ''),
      cover: effectiveCover,
      coverSource: coverFromMatch ? 'match' : effectiveCover ? 'bilibili' : 'none',
      coverSourceLabel,
      lyricsSource: storedLyricsSource || null,
      lyricsSourceLabel,
    },
    matched: validMatch && row.match_title
      ? { title: String(row.match_title), artist: String(row.match_artist || ''), cover: String(row.match_cover || '') }
      : null,
    cleanConfidence,
    cleanConfidenceLabel: `${cleanInfo.confidence} · 上限 ${cleanCap.toFixed(2)}`,
    matchConfidence,
    matchConfidenceLabel: confidenceLabel(
      matchConfidence, settings.matchAutoAdoptThreshold, settings.matchPendingThreshold,
    ),
    score,
    lyricsConfidence: lyric ? Number(lyric.confidence) || 0 : null,
    matchedAt: validMatch ? (row.matched_at ?? null) : null,
    matchSourceLabel,
    songId: songId || null,
    original: { title: originalTitle, artist: originalArtist, cover: originalCover, duration: row0.duration || 0 },
    pendingCandidate: (() => {
      const raw = parseJson(row.extra_json).pendingCandidate
      return raw ? (parseJson(raw) as MatchDetail['pendingCandidate']) : null
    })(),
  }
}

export const songService = {
  /** 统一歌曲入口：写 music、建 lyrics 空槽并抓字幕；song_cache 由 autoMatch 完成后统一建立 */
  ensureSong(track: Track): Promise<{ id: string; cid: number; track: Track }> {
    // 缺 cid 时以 bvid 为键，同一视频的补页任务复用，避免重复请求
    const key = track?.cid ? `${track.bvid}:${track.cid}` : (track?.bvid || track?.id || '')
    if (!key) return Promise.reject(new Error('缺少歌曲标识'))
    return dedupe(`ensure:${key}`, async () => {
      const full = await resolveTrack(track)
      const id = musicIdOf(full, full.cid)
      // 用补齐后的 id/cid 落库，避免 bvid:0 让所有曲挤进 cid=0 同一行
      const normalized: Track = { ...full, id, cid: full.cid }
      localStore.ensureTrackSnapshot(normalized)
      lyricsService.ensure(id)
      // music 行就绪即发起字幕抓取；无字幕保持 None，任务去重避免重复请求
      lyricsService.ensureBiliSubtitlesForTrack(normalized)
      // 自动匹配是检查型任务：已有结果 / 手动确认会直接复用；song_cache 在匹配流程结束后只建一次
      void this.autoMatch(normalized).catch(() => {})
      return { id, cid: full.cid, track: normalized }
    })
  },

  /**
   * 启动自修复：老数据里部分分 P 入库时误写了视频总标题（如合集 P1 写成「【神仙打架】…合集」）。
   * 按 bvid 批量回源 details，只有 bl_title 与 details.title 完全一致、且该 cid 的分 P 名不同才纠正；
   * 已匹配 / 人工确认 / 用户改过展示名的行不动，失败静默跳过不阻塞启动。
   */
  async repairRawTitles(): Promise<number> {
    const candidates = listSuspiciousRawTitles()
    if (!candidates.length) return 0
    const groups = new Map<string, typeof candidates>()
    for (const row of candidates) {
      const list = groups.get(row.bvid) ?? []
      list.push(row)
      groups.set(row.bvid, list)
    }
    let fixed = 0
    for (const [bvid, rows] of groups) {
      try {
        const details = await bili.getVideoDetails(bvid)
        const totalTitle = String(details?.title ?? '').trim()
        if (!totalTitle) continue
        const pages: any[] = Array.isArray(details?.pages) && details.pages.length
          ? details.pages
          : await bili.getPageList(bvid).catch(() => [] as any[])
        for (const row of rows) {
          if (String(row.bl_title ?? '') !== totalTitle) continue
          const page = pages.find((p) => p?.cid === row.cid || p?.page === row.page)
          const part = String(page?.part ?? '').trim()
          if (!part || part === totalTitle) continue
          if (correctBiliRaw(row.cid, {
            title: part,
            up: String(details?.owner?.name ?? ''),
            cover: String(page?.first_frame ?? details?.pic ?? ''),
            duration: Number(page?.duration ?? 0),
          })) fixed += 1
        }
      } catch {
        // 离线 / 接口失败：保留原样，下次启动再试
      }
    }
    return fixed
  },

  /** 批量准备：返回带真实 id/cid 的曲目；单曲失败保留原样，不阻塞整批入歌单/入队 */
  async prepareTracks(tracks: Track[]): Promise<Track[]> {
    return Promise.all((tracks ?? []).map(async (track) => {
      if (!track?.bvid && !track?.cid) return track
      try {
        return (await this.ensureSong(track)).track
      } catch {
        return track
      }
    }))
  },

  /** 加入歌单 / 搜索后自动匹配：本地优先，高置信采纳，中置信待确认，低置信丢弃 */
  async autoMatch(track: Track): Promise<{
    id: string
    meta: TrackMeta | null
    fromLocal: boolean
    status?: string
    confidence?: number
    candidate?: MetaCandidate
  }> {
    // 搜索结果的 id 可能是 bvid:0（B 站搜索接口不带 cid）。这里与 ensureSong 共用
    // resolveTrack 归一化后再取 id，保证匹配结果写进同一条 music / song_cache，
    // 并把本地已有 meta 返回给渲染层，避免「库里已匹配、界面仍显示原始标题」。
    const full = await resolveTrack(track).catch(() => track)
    const id = full.id || (full.bvid ? `${full.bvid}:${full.cid || 0}` : '')
    if (!id) return { id: '', meta: null, fromLocal: false, status: 'invalid' }
    return dedupe(`match:${id}`, async () => {
      try {
        // 匹配过的曲目优先复用 song_cache 的生效展示信息，不受自动匹配开关影响：
        // 开关只控制「是否去曲库搜新歌」，不该让已生效的匹配退回 B 站原始标题
        const local = localStore.getMeta(id)
        if (local) return { id, meta: local, fromLocal: true, status: 'local' }
        const settings = localStore.getSettings()
        if (settings.autoMatchEnabled === false) {
          return { id, meta: null, fromLocal: false, status: 'disabled' }
        }
        const row = localStore.getMusicRow(id)
        // 自动任务不得覆盖人工确认结果
        if (Number(row?.match_status) === 3) {
          return { id, meta: local ?? null, fromLocal: true, status: 'manual' }
        }
        const duration = await resolveTrackDurationSec(
          id, full.bvid, full.cid, row?.duration ?? full.duration ?? 0,
        )
        const searchTitle = matchSearchTitle(full, row)
        const { outcome, confidence, adopt, pending } = await evaluate(
          id, searchTitle, full.artist, duration ?? 0,
        )
        const candidate = outcome.candidate
        if (!candidate || isNoOpMatch(candidate, {
          title: full.title, artist: full.artist, cover: full.cover,
        })) return { id, meta: null, fromLocal: false, confidence, status: 'none' }
        if (confidence < pending) return { id, meta: null, fromLocal: false, confidence, status: 'discarded' }
        if (confidence < adopt) {
          localStore.savePendingCandidate(id, candidate)
          return { id, meta: null, fromLocal: false, confidence, candidate, status: 'pending' }
        }
        await admitCandidate(id, candidate, outcome.score ?? undefined, full)
        return { id, meta: localStore.getMeta(id) ?? null, fromLocal: false, confidence, status: 'adopted' }
      } finally {
        // 匹配结束后再建展示快照：命中时 admitCandidate 已 refresh 成最终值，这里因行已存在跳过；
        // 未命中 / 待确认 / 失败 / 关闭自动匹配时，这里兜底建一次初始快照，避免先写未匹配态再覆盖。
        songCacheService.ensure(id)
      }
    })
  },

  /** 单曲强制重匹配：用户主动触发，忽略本地结果但仍拒绝否决 / 低置信候选 */
  rematchOne(id: string): Promise<{ updated: boolean; detail: MatchDetail | null }> {
    return dedupe(`rematch:${id}`, async () => {
      const raw = localStore.getRawMusic(id)
      if (!raw?.title) return { updated: false, detail: buildMatchDetail(id) }
      const row = localStore.getMusicRow(id)
      const duration = await resolveTrackDurationSec(id, raw.bvid, raw.cid, row?.duration ?? 0)
      const searchTitle = matchSearchTitle(raw as Track, row)
      const { outcome, confidence } = await evaluate(id, searchTitle, raw.artist, duration ?? 0)
      const rejected = Boolean(outcome.score?.veto) || confidence < 0.5
      if (!outcome.candidate || rejected || isNoOpMatch(outcome.candidate, raw)) {
        return { updated: false, detail: buildMatchDetail(id) }
      }
      await admitCandidate(id, outcome.candidate, outcome.score ?? undefined)
      return { updated: true, detail: buildMatchDetail(id) }
    })
  },

  /** 批量重匹配：逐曲串行、去重、带进度与取消；与单曲重匹配共用采纳逻辑 */
  async batchRematch(
    mode: 'unmatched' | 'lowConfidence',
    onProgress: (p: { total: number; done: number; updated: number; failed: number; status: string }) => void,
    isCancelled: () => boolean,
  ): Promise<{ total: number; done: number; updated: number; failed: number; cancelled: boolean }> {
    const ids = localStore.listRematchTargets(mode)
    const total = ids.length
    let done = 0
    let updated = 0
    let failed = 0
    onProgress({ total, done, updated, failed, status: 'running' })
    for (const id of ids) {
      if (isCancelled()) break
      try {
        const ok = await this.rematchOne(id)
        if (ok.updated) updated += 1
      } catch { failed += 1 }
      done += 1
      if (done % 3 === 0 || done === total) {
        onProgress({ total, done, updated, failed, status: 'running' })
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const cancelled = isCancelled()
    onProgress({ total, done, updated, failed, status: cancelled ? 'cancelled' : 'done' })
    return { total, done, updated, failed, cancelled }
  },

  /** 信息选择保存：候选写 match_*，手写名覆盖 song_cache */
  applyInfoSelection(id: string, input: InfoSelectionInput): void {
    localStore.applyInfoSelection(id, input)
    songCacheService.refresh(id)
    const row = localStore.getMusicRow(id)
    if (!row) return
    if (input.edit.title || input.edit.artist || input.edit.cover) {
      songCacheService.set(Number(row.cid), {
        title: input.edit.title || row.used_title || null,
        artist: input.edit.artist || null,
        cover: input.edit.cover || row.used_cover || null,
      })
    }
  },

  clearMatch(id: string): void {
    localStore.clearMeta(id)
    songCacheService.refresh(id)
  },

  confirmMatch(id: string): MatchDetail | null {
    localStore.confirmMatch(id)
    songCacheService.refresh(id)
    return buildMatchDetail(id)
  },

  getDetail(id: string): MatchDetail | null {
    return buildMatchDetail(id)
  },

  getMeta(id: string): TrackMeta | undefined {
    return localStore.getMeta(id)
  },

  isValidMatchSource(source: unknown): boolean {
    return localStore.isValidMatchSource(source)
  },

  fixDuration(id: string, duration: number): void {
    localStore.fixDuration(id, duration)
  },

  clearMatchCache(): number {
    return clearMatchCache()
  },

  /** 清洗规则保存 / 恢复默认 / 备份导入后重算全部曲目的清洗快照 */
  refreshCleaning(): number {
    return refreshAllCleaning()
  },

  matchCacheSize(): number {
    return getMatchCacheSize()
  },
}
