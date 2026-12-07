/**
 * bbsound.db：playlists / music / song_cache / lyrics / play_history 五张表。
 *
 * 表结构严格按用户 DDL：music 以 cid 为主键；原始信息用 bl_* 列；清洗结果落
 * clean_confidence / cleaned_title；曲库结果落 match_*；扩展字段（songId / 封面
 * 来源 / 待确认候选 / 匹配时间）统一放 extra_json。
 * song_cache 是「全局展示快照表」（主键 cid），独立保存 used_title/used_artist/
 * used_cover：歌单与队列的展示名一律读它，music 里不再有 used_* 兜底。
 * 歌单与歌曲不再用中间表关联，playlists.cids_json 存有序 cid 数组，应用层按该
 * 数组顺序展示（SQL 查询不保证顺序）。
 * 队列不落 bbsound.db：仅内存维护，退出时写独立的 queue.json，启动 hydrate 恢复。
 * lyrics 每个 cid 仅一行：bl_* 存 B 站字幕，source_* 存平台歌词，
 * priority 是生效开关：0 无歌词 / 1 用 bl_content / 2 用 source_content。
 * source_format 存歌词格式（lrc 等），来源名打包进 source_content 的 _source；
 * 无独立 bl_url 列，字幕 URL 也不需要落库。
 *
 * 数据库内部以整数 cid 为主键，渲染层仍用 bvid:cid 字符串 id；转换集中在
 * resolveMusicId / toExternalMusicId，上层 IPC 与 React 代码无需改 id 类型。
 * musicView 把库列映射为上层字段；priority 只认 0/1/2，source_format 只存格式。
 * song_cache 只由 SongCacheService 调度，低层写入口为 writeSongCache，值无变化不 UPDATE。
 * 不做旧库兼容：表结构变更需删库重建，不补列、不归一化历史值。
 *
 * @file db.ts
 * @description SQLite 数据层，管理五张表的建表与各表行级读写；业务写入由 data/services 统一负责
 * @dependencies better-sqlite3、node:path、../../bridge/types、../utils/cacheDir、./settingsFile、./matchEngine、./matchScoring
 * @usedBy store.ts、data/services/*、data/backup.ts
 * @note 无表结构迁移，删列只需代码不再读写该列；match_source_url 存平台歌曲页 URL，
 *       lyrics 的来源 / URL / songId / confidence 打包进 source_content JSON；song_cache 唯一低层写入口是 writeSongCache
 */
import Database from 'better-sqlite3'
import { join } from 'node:path'
import type {
  InfoSelectionInput, LyricData, MatchScoreInfo, MetaCandidate, Playlist, PlayRecord, Track, TrackMeta,
} from '../../bridge/types'
import { DEFAULT_CLEAN_TITLE_MIN_CONFIDENCE, DEFAULT_LYRICS_CONFIDENCE_THRESHOLD } from '../../bridge/types'
import { getAppDataDir } from '../utils/cacheDir'
import { settingsFileStore } from './settingsFile'
import { extractSongInfoDetailed } from './matchEngine'
import { cleanCapOf } from './matchScoring'

/** JSON 列（match_score / extra_json / source_content）统一解析入口 */
export function parseJson(raw: unknown): Record<string, any> {
  if (!raw) return {}
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    return value && typeof value === 'object' ? value as Record<string, any> : {}
  } catch {
    return {}
  }
}

/**
 * 把歌词 + 来源 + URL + songId + confidence 打包进 source_content（DDL 无独立列）。
 * source_format 改为存格式后，来源名一并塞进 JSON 的 _source，读取时从这里还原。
 */
function packSourceContent(
  lyric: LyricData, source: string, sourceUrl: string, songId: string, confidence: number, manual = false,
): string {
  return JSON.stringify({
    ...lyric, _source: source, _sourceUrl: sourceUrl, _songId: songId, _confidence: confidence, _manual: manual,
  })
}

/** 从 source_content 解出歌词与附带的来源信息；来源只认 JSON 里的 _source */
function unpackSourceContent(
  raw: string,
): { lyric: LyricData; source: string; sourceUrl: string; songId: string; confidence: number; manual: boolean } | undefined {
  try {
    const data = JSON.parse(raw) as Record<string, any>
    const { _source, _sourceUrl, _songId, _confidence, _manual, ...lyric } = data
    if (!(lyric as LyricData).lines?.length) return undefined
    return {
      lyric: lyric as LyricData,
      source: String(_source ?? ''),
      sourceUrl: String(_sourceUrl ?? ''),
      songId: String(_songId ?? ''),
      confidence: Number(_confidence) || 0,
      manual: Boolean(_manual),
    }
  } catch {
    return undefined
  }
}

/**
 * 生效槽位：0 无歌词 / 1 用 bl_content / 2 用 source_content。
 * 只认 0/1/2，其余值视为无歌词；历史优先级不做归一化。
 */
function activeSlot(row: any): 0 | 1 | 2 {
  const p = Number(row?.priority)
  return p === 1 || p === 2 ? p : 0
}

/**
 * 把渲染层的 bvid:cid 字符串拆成库里的两段。用 lastIndexOf(':') 是因为 bvid 不含冒号，
 * 而 cid 段若非数字则归 0（视作无效 id），交给调用方按缺 cid 处理。
 */
function splitMusicId(id: string): { bvid: string; cid: number } {
  const pos = (id ?? '').lastIndexOf(':')
  if (pos < 0) return { bvid: id ?? '', cid: 0 }
  const bvid = id.slice(0, pos)
  const cid = Number(id.slice(pos + 1))
  return { bvid, cid: Number.isFinite(cid) ? cid : 0 }
}

/** splitMusicId 的逆操作：把库行拼回 bvid:cid 字符串 id */
const toExternalMusicId = (row: { bvid: string; cid: number }): string => `${row.bvid}:${row.cid}`

/** 歌单类型：渲染层的 my/favorites/subscription → 库里的 0/1/2（DDL 未列，补回以保留收藏/订阅区分） */
const playlistTypeCode = (type: string | undefined, source?: string): number =>
  type === 'favorites' || (!type && source === 'bilibili') ? 1
    : type === 'subscription' ? 2 : 0
/** 库里的 0/1/2 还原为渲染层的 my/favorites/subscription */
const playlistTypeName = (type: number): Playlist['type'] =>
  type === 1 ? 'favorites' : type === 2 ? 'subscription' : 'my'

/** 匹配状态：0 未匹配 / 1 待确认 / 2 自动采纳 / 3 手动确认 */
const MATCH_AUTO = 2
const MATCH_MANUAL = 3
/** 合法匹配来源白名单：仅三个曲库；manual 不是来源，只体现在 status=3 */
const MATCH_SOURCES = ['qq', 'netease', 'kugou'] as const
/** 类型守卫：判断字符串是否三个曲库之一（忽略大小写） */
const isMatchSource = (s: unknown): s is (typeof MATCH_SOURCES)[number] =>
  typeof s === 'string' && (MATCH_SOURCES as readonly string[]).includes(s.toLowerCase())
/** 是否已匹配：status 为 2（自动采纳）或 3（手动确认） */
const isMatchedStatus = (s: unknown): boolean => Number(s) === MATCH_AUTO || Number(s) === MATCH_MANUAL

/** 字幕槽无数据标记：music 入库即写，读取端一律视为「没有 B 站字幕」 */
const LYRICS_NONE = 'None'
/** 判断是否为「无数据」标记：空串或字符串 'None'（B 站字幕入库时无字幕即写 None） */
const isNoneValue = (v: unknown): boolean => {
  const s = String(v ?? '')
  return !s || s.toLowerCase() === 'none'
}
/** 值规范化：无数据统一写成 'None' 标记，否则转字符串 */
const noneOr = (v: unknown): string => isNoneValue(v) ? LYRICS_NONE : String(v)
/** 该 lyrics 行是否有有效的 B 站字幕：bl_format/bl_content 都不是 None */
const hasBiliSubtitle = (row: any): boolean =>
  Boolean(row && !isNoneValue(row.bl_format) && !isNoneValue(row.bl_content))

/** 平台歌曲页 URL：写进 match_source_url */
export function platformSongUrl(platform: string, songId?: string): string {
  if (!songId) return ''
  if (platform === 'qq') return `https://y.qq.com/n/ryqq/songDetail/${songId}`
  if (platform === 'netease') return `https://music.163.com/#/song?id=${songId}`
  if (platform === 'kugou') return `https://www.kugou.com/song/#hash=${songId}`
  return ''
}

/** 未匹配时封面来源指向 B 站视频本身 */
function biliVideoUrl(bvid: string, page?: number): string {
  if (!bvid) return ''
  return `https://www.bilibili.com/video/${bvid}${page && page > 1 ? `?p=${page}` : ''}`
}

/** 未匹配的 match_score：各项为 0，避免详情里把「未匹配」当成低分匹配 */
function videoMatchScore(): MatchScoreInfo {
  return {
    score: 0, cleanCap: 0, baseScore: 0, rankBonus: 0,
    sTitle: 0, sArtist: 0, sDuration: 0, durationMissing: true,
    veto: null, cleanConfidence: 'none',
  }
}

/** 清洗快照：只由 B 站原始标题决定，不随曲库候选或手动确认改变 */
function cleaningOf(rawTitle: string): { confidence: number; title: string } {
  const info = extractSongInfoDetailed(rawTitle ?? '')
  return { confidence: cleanCapOf(info.confidence), title: info.title || '' }
}

/** 清洗规则变更后重算全部 music 行；无变化不写库，并修正由旧清洗结果生成的 used_title */
export function refreshAllCleaning(): number {
  const rows = db.prepare('SELECT cid, bl_title, clean_confidence, cleaned_title FROM music').all() as any[]
  return db.transaction(() => {
    const now = Date.now()
    let updated = 0
    const stale: Array<{ cid: number; oldCleanedTitle: string }> = []
    for (const row of rows) {
      const next = cleaningOf(row.bl_title || '')
      const oldCleanedTitle = String(row.cleaned_title ?? '')
      if (Number(row.clean_confidence) === next.confidence && oldCleanedTitle === next.title) continue
      db.prepare('UPDATE music SET clean_confidence = ?, cleaned_title = ?, updated_at = ? WHERE cid = ?')
        .run(next.confidence, next.title || null, now, row.cid)
      if (oldCleanedTitle) stale.push({ cid: row.cid, oldCleanedTitle })
      updated += 1
    }
    for (const item of stale) {
      const cache = songCacheRow(item.cid)
      // 只修正仍使用旧清洗名的快照，不覆盖用户手写的展示名
      if (!cache || String(cache.used_title ?? '') !== item.oldCleanedTitle) continue
      const row = musicRowByCid(item.cid)
      if (!row) continue
      const nextUsed = fallbackUsed(row)
      writeSongCache(item.cid, {
        title: nextUsed.title,
        artist: cache.used_artist ?? null,
        cover: cache.used_cover ?? null,
      })
    }
    return updated
  })()
}

/** bbsound.db 的绝对路径 */
const dbFile = () => join(getAppDataDir(), 'bbsound.db')

const db = new Database(dbFile())
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.pragma('busy_timeout = 5000')

db.exec(`
  CREATE TABLE IF NOT EXISTS music (
    cid              INTEGER PRIMARY KEY,                -- B 站分P cid（全局主键）
    bvid             TEXT NOT NULL,
    page             INTEGER NOT NULL DEFAULT 1,
    bl_title         TEXT NOT NULL DEFAULT '',           -- B 站原始标题
    bl_up            TEXT NOT NULL DEFAULT '',           -- B 站原始 UP 主
    bl_cover         TEXT NOT NULL DEFAULT '',           -- B 站原始封面
    bl_duration      INTEGER NOT NULL DEFAULT 0,
    clean_confidence REAL NOT NULL DEFAULT 0,            -- 清洗置信度
    cleaned_title    TEXT,                               -- 清洗后的标题
    match_status     INTEGER NOT NULL DEFAULT 0,         -- 0 未匹配 / 1 待确认 / 2 自动采纳 / 3 手动确认
    match_score      TEXT,                               -- MatchScoreInfo JSON（含 cleanCap）
    match_source     TEXT,
    match_source_url TEXT,                               -- 平台歌曲页 URL
    match_title      TEXT,
    match_artist     TEXT,
    match_cover      TEXT,
    extra_json       TEXT NOT NULL DEFAULT '{}',         -- songId / coverSource / pendingCandidate / matchedAt
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS playlists (
    client_id     TEXT PRIMARY KEY,
    playlist_name TEXT NOT NULL,
    source        TEXT NOT NULL DEFAULT 'local',
    type          INTEGER NOT NULL DEFAULT 0,            -- 0 my / 1 favorites / 2 subscription
    bili_fav_id   TEXT,                                  -- B 站收藏夹同步 id
    cids_json     TEXT NOT NULL DEFAULT '[]',            -- 有序 cid 数组：歌单曲目的唯一来源与顺序
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  );

  -- 全局展示快照表：与歌单解耦，按 cid 唯一；展示名只认这里
  CREATE TABLE IF NOT EXISTS song_cache (
    cid          INTEGER PRIMARY KEY REFERENCES music(cid) ON DELETE CASCADE,
    used_title   TEXT,
    used_artist  TEXT,
    used_cover   TEXT,
    updated_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS lyrics (
    cid            INTEGER PRIMARY KEY REFERENCES music(cid) ON DELETE CASCADE,
    bl_format      TEXT NOT NULL DEFAULT 'None',         -- 歌词格式：'lrc' | 'json' | 'None'（字幕槽，入库即写）
    bl_content     TEXT NOT NULL DEFAULT 'None',         -- B 站字幕（JSON.stringify(LyricData)），无字幕写 'None'
    source_format  TEXT NOT NULL DEFAULT '',             -- 歌词格式：'lrc' | 'json'（平台槽）
    source_content TEXT NOT NULL DEFAULT '',             -- 平台歌词（打包 lyric + source + URL + songId + confidence）
    priority       INTEGER NOT NULL DEFAULT 0,           -- 生效槽位：0 无歌词 / 1 用 bl_content / 2 用 source_content
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS play_history (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    cid       INTEGER NOT NULL REFERENCES music(cid) ON DELETE CASCADE,
    played_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_play_history_time ON play_history(played_at DESC);
`)

// clean_* 只在 music 入库时算一次；规则保存后由 refreshCleaning 全量重算，启动不重算
normalizeLyricsNone()

/* ==================== id 映射与行 → 上层字段映射 ==================== */

function musicRowByCid(cid: number): any | undefined {
  if (!cid) return undefined
  return db.prepare('SELECT * FROM music WHERE cid = ?').get(cid)
}

/** 把外部 id 解析为库内整数 cid；不存在 / id 非法时返回 undefined */
function findMusicId(musicId: string): number | undefined {
  const { cid } = splitMusicId(musicId)
  return musicRowByCid(cid) ? cid : undefined
}

/** 建 music 行所需的最小字段集合 */
interface MusicSeed {
  title?: string
  artist?: string
  cover?: string
  duration?: number
  page?: number
}

/** 读取 song_cache 快照行（全局展示快照，按 cid 唯一） */
function songCacheRow(cid: number): any | undefined {
  if (!cid) return undefined
  return db.prepare('SELECT * FROM song_cache WHERE cid = ?').get(cid)
}

/**
 * song_cache 展示值生成规则（只在入库清洗完成 / 搜索匹配完成 / 手动写入时写入）：
 * - title：clean_confidence 够高时用 cleaned_title，否则回退 bl_title
 * - artist：只认三平台匹配到的 match_artist，绝不写 UP 主名；没有则为 null
 * - cover：match_cover > bl_cover，不考虑缓存现状（match_cover 有值即用它）
 */
function fallbackUsed(row: any): { title: string; artist: string | null; cover: string } {
  const matched = isMatchedStatus(row.match_status) && isValidMatchSource(row.match_source)
  const cleanTitle = Number(row.clean_confidence) >= DEFAULT_CLEAN_TITLE_MIN_CONFIDENCE
    ? String(row.cleaned_title || '') : ''
  return {
    title: cleanTitle || String(row.bl_title || ''),
    artist: matched && row.match_artist ? String(row.match_artist) : null,
    cover: (row.match_cover ? String(row.match_cover) : String(row.bl_cover || '')) || '',
  }
}

/** song_cache 唯一低层写入口：值无变化不执行 UPDATE；业务侧只允许 SongCacheService 调用 */
export function writeSongCache(
  cid: number,
  values: { title: string | null; artist: string | null; cover: string | null },
): void {
  if (!cid) return
  const title = String(values.title ?? '')
  const artist = values.artist ? String(values.artist) : null
  const cover = String(values.cover ?? '')
  const existing = songCacheRow(cid)
  if (existing) {
    if ((existing.used_title ?? '') === title
      && (existing.used_artist ?? null) === artist
      && (existing.used_cover ?? '') === cover) return
    db.prepare(`
      UPDATE song_cache SET used_title=?, used_artist=?, used_cover=?, updated_at=? WHERE cid=?
    `).run(title, artist, cover, Date.now(), cid)
    return
  }
  db.prepare(`
    INSERT INTO song_cache (cid, used_title, used_artist, used_cover, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(cid, title, artist, cover, Date.now())
}

/** 确保 song_cache 有该 cid 的快照；已存在直接复用，不覆盖用户改过的展示名 */
export function ensureSongCache(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid || songCacheRow(cid)) return
  const row = musicRowByCid(cid)
  if (!row) return
  const used = fallbackUsed(row)
  writeSongCache(cid, used)
}

/** 单曲入歌单/入队列：只填 music；song_cache 由 SongCacheService 负责建立 */
export function ensureTrackSnapshot(track: Track): void {
  if (!track?.cid) return
  upsertMusic(track)
}

/** 按 music 当前状态重算 song_cache（自动匹配 / 人工确认 / 清除匹配后调用） */
export function syncSongCache(
  musicId: string,
  override?: { title?: string | null; artist?: string | null; cover?: string | null },
): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  const row = musicRowByCid(cid)
  if (!row) return
  const used = fallbackUsed(row)
  const title = override?.title ? override.title : used.title
  const artist = override?.artist ? override.artist : used.artist
  const cover = override?.cover ? override.cover : used.cover
  writeSongCache(cid, { title, artist, cover })
}

/**
 * 启动自修复候选：原始标题仍带「合集 / 分P / 全 N 首」等视频总标题特征，
 * 且尚未被曲库采纳或人工确认的行。只对这类行回源核对，不扫描全部未匹配曲目。
 */
export function listSuspiciousRawTitles(): Array<{ cid: number; bvid: string; page: number; bl_title: string }> {
  return db.prepare(`
    SELECT cid, bvid, page, bl_title FROM music
    WHERE match_status IN (0, 1) AND match_source IS NULL
      AND (bl_title LIKE '%合集%' OR bl_title LIKE '%分P%' OR bl_title LIKE '%分p%' OR bl_title LIKE '%首%')
  `).all() as Array<{ cid: number; bvid: string; page: number; bl_title: string }>
}

/**
 * 回源修正 bl_* 原始快照：仅用于「该 P 入库时误写成视频总标题」的场景。
 * 匹配结果 / 人工确认 / 用户改过的展示名一律不碰；只有展示名仍等于旧 bl_title 时才同步 song_cache。
 */
export function correctBiliRaw(
  cid: number,
  fix: { title: string; up?: string; cover?: string; duration?: number },
): boolean {
  const row = musicRowByCid(cid)
  if (!row || isMatchedStatus(row.match_status) || isMatchSource(row.match_source)) return false
  const title = String(fix.title ?? '').trim()
  const oldTitle = String(row.bl_title ?? '')
  if (!title || title === oldTitle) return false
  const cache = songCacheRow(cid)
  const cacheFollowsRaw = Boolean(cache && String(cache.used_title ?? '') === oldTitle)
  const cleaning = cleaningOf(title)
  db.prepare(`
    UPDATE music SET bl_title=?, bl_up=?, bl_cover=?, bl_duration=?,
      clean_confidence=?, cleaned_title=?, updated_at=? WHERE cid=?
  `).run(
    title,
    String(fix.up ?? '').trim() || String(row.bl_up ?? ''),
    String(fix.cover ?? '').trim() || String(row.bl_cover ?? ''),
    Math.round(Number(fix.duration ?? 0)) || Number(row.bl_duration) || 0,
    cleaning.confidence, cleaning.title || null, Date.now(), cid,
  )
  if (cacheFollowsRaw) syncSongCache(`${row.bvid}:${cid}`)
  return true
}

/** music 行 → 上层友好对象：库列映射为上层字段，并解析 JSON 列；used_* 只认 song_cache */
function musicView(row: any): any {
  const extra = parseJson(row.extra_json)
  const cache = songCacheRow(row.cid)
  const used = cache ? {
    used_title: cache.used_title ?? null,
    used_artist: cache.used_artist ?? null,
    used_cover: cache.used_cover ?? null,
  } : { used_title: null, used_artist: null, used_cover: null }
  return {
    ...row,
    music_id: toExternalMusicId(row),
    title: row.bl_title,
    artist: row.bl_up,
    cover: row.bl_cover,
    duration: row.bl_duration,
    song_id: extra.songId ?? null,
    cover_source: extra.coverSource ?? null,
    cover_source_url: extra.coverSourceUrl ?? row.match_source_url ?? null,
    ...used,
    pending_candidate: extra.pendingCandidate ?? null,
    matched_at: extra.matchedAt ?? null,
    score: row.match_score ? parseJson(row.match_score) as MatchScoreInfo : null,
  }
}

/** 按 bvid:cid 找得到就返回 cid；找不到时按初始曲目信息插一行占位 */
function resolveMusicId(musicId: string, seed: MusicSeed = {}): number {
  const { bvid, cid } = splitMusicId(musicId)
  const found = musicRowByCid(cid)
  if (found) return cid
  const now = Date.now()
  const title = seed.title ?? ''
  const artist = seed.artist ?? ''
  const cover = seed.cover ?? ''
  const cleaning = cleaningOf(title)
  db.prepare(`
    INSERT INTO music
      (cid, bvid, page, bl_title, bl_up, bl_cover, bl_duration,
       clean_confidence, cleaned_title, match_score,
       extra_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    cid, bvid, Math.round(seed.page ?? 1), title, artist, cover, Math.round(seed.duration ?? 0),
    cleaning.confidence, cleaning.title, JSON.stringify(videoMatchScore()),
    JSON.stringify({ coverSource: 'bilibili', coverSourceUrl: biliVideoUrl(bvid, seed.page) }),
    now, now,
  )
  ensureLyrics(`${bvid}:${cid}`)
  return cid
}

/** 保存歌单时更新 B 站原始信息；bl_* 只认首次入库，绝不覆盖 */
function upsertMusic(track: Track): number {
  // cid 是唯一身份：优先取 track.cid，id 尾段只作兜底。搜索结果 id 可能是 bvid:0，
  // 若只按 id 拆 cid 会把整首歌写进 cid=0 的占位行（不进任何歌单，展示永远丢失）。
  const idParts = splitMusicId(track.id || `${track.bvid}:${track.cid}`)
  const cid = Number(track?.cid) || idParts.cid
  const bvid = track.bvid || idParts.bvid
  const existing = musicRowByCid(cid)
  const now = Date.now()
  if (!existing) {
    const cleaning = cleaningOf(track.title ?? '')
    db.prepare(`
      INSERT INTO music
        (cid, bvid, page, bl_title, bl_up, bl_cover, bl_duration,
         clean_confidence, cleaned_title, match_score, extra_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cid, bvid, Math.round(track.page ?? 1),
      track.title ?? '', track.artist ?? '', track.cover ?? '', Math.round(track.duration ?? 0),
      cleaning.confidence, cleaning.title, JSON.stringify(videoMatchScore()),
      JSON.stringify({ coverSource: 'bilibili', coverSourceUrl: biliVideoUrl(bvid, track.page) }),
      now, now,
    )
    ensureLyrics(`${bvid}:${cid}`)
    return cid
  }
  const page = Math.round(track.page ?? 1)
  const duration = Math.round(track.duration ?? 0)
  if (Number(existing.page) !== page || Number(existing.bl_duration) !== duration) {
    db.prepare(`
      UPDATE music SET page = ?, bl_duration = ?, updated_at = ? WHERE cid = ?
    `).run(page, duration, now, cid)
  }
  ensureLyrics(`${bvid}:${cid}`)
  return cid
}

/** 按外部 id 取原始 music 行（未做 musicView 映射） */
function rowFor(musicId: string): any | undefined {
  const row = musicRowByCid(splitMusicId(musicId).cid)
  return row ? musicView(row) : undefined
}

/** 合并 patch 到 extra_json；值为 null/undefined 时删除对应键 */
function nextExtraJson(row: any, patch: Record<string, unknown>): string {
  const extra = parseJson(row?.extra_json)
  for (const [key, value] of Object.entries(patch)) {
    if (value == null) delete extra[key]
    else extra[key] = value
  }
  return JSON.stringify(extra)
}

/** 待确认候选从 extra_json.pendingCandidate 读取 */
function pendingCandidateOf(row: any): string | null {
  if (!row) return null
  const raw = parseJson(row.extra_json).pendingCandidate
  if (raw == null) return null
  return typeof raw === 'string' ? raw : JSON.stringify(raw)
}

/* ==================== music 匹配列读写 ==================== */

/** 更新 music 的匹配列；所有写 match_* 的路径共用 */
function writeMatch(
  musicId: string,
  status: number,
  patch: {
    title?: string | null
    artist?: string | null
    cover?: string | null
    source?: string | null
    songId?: string | null
    matchedAt?: number | null
    score?: MatchScoreInfo | null
    coverSource?: string | null
    coverSourceUrl?: string | null
    seed?: MusicSeed
  },
): void {
  const cid = resolveMusicId(musicId, patch.seed)
  const row = musicRowByCid(cid)
  const rawSource = patch.source === undefined ? row.match_source : patch.source
  const source = typeof rawSource === 'string' ? rawSource.toLowerCase() : rawSource
  if (patch.source !== undefined && !isMatchSource(source)) {
    throw new Error(`match_source 只能是 qq / netease / kugou，收到：${String(source)}`)
  }
  if (isMatchedStatus(status) && !isMatchSource(source)) {
    throw new Error(`match_status=${status} 时 match_source 必须是 qq / netease / kugou`)
  }
  const extra = parseJson(row.extra_json)
  const songId = patch.songId === undefined ? (extra.songId ?? null) : patch.songId
  const matchSourceUrl = isMatchSource(source) && songId
    ? platformSongUrl(source, songId)
    : (patch.coverSourceUrl === undefined ? (row.match_source_url ?? null) : patch.coverSourceUrl)
  const nextExtra = nextExtraJson(row, {
    songId,
    coverSource: patch.coverSource === undefined ? (extra.coverSource ?? null) : patch.coverSource,
    coverSourceUrl: patch.coverSourceUrl === undefined ? (extra.coverSourceUrl ?? null) : patch.coverSourceUrl,
    matchedAt: patch.matchedAt === undefined ? (extra.matchedAt ?? Date.now()) : patch.matchedAt,
  })
  const score = patch.score === undefined
    ? (row.match_score ?? null)
    : (patch.score ? JSON.stringify(patch.score) : null)
  const cleanConfidence = Number(row.clean_confidence) || 0
  const cleanedTitle = row.cleaned_title ?? null
  db.prepare(`
    UPDATE music SET
      match_status = ?, match_title = ?, match_artist = ?, match_cover = ?, match_source = ?,
      match_source_url = ?, match_score = ?, clean_confidence = ?, cleaned_title = ?,
      extra_json = ?, updated_at = ?
    WHERE cid = ?
  `).run(
    status,
    patch.title ?? null, patch.artist ?? null, patch.cover ?? null, source ?? null,
    matchSourceUrl, score, cleanConfidence, cleanedTitle,
    nextExtra, Date.now(), cid,
  )
  // song_cache 由 SongCacheService 在匹配写完后统一刷新，这里不再直接写缓存
}

/** 按 id 查询曲目，返回带 song_cache 展示名覆盖的 Track；不存在返回 undefined */
export function queryMusic(musicId: string): Track | undefined {
  const row = rowFor(musicId)
  if (!row) return undefined
  return {
    id: row.music_id, bvid: row.bvid, cid: row.cid,
    title: row.title, artist: row.artist, cover: row.cover,
    duration: row.duration, page: row.page,
  }
}

/** 只有 qq / 网易云 / 酷狗三个曲库来源才算「有效匹配」 */
export function isValidMatchSource(source: unknown): boolean {
  return isMatchSource(source)
}

/** 曲库匹配结果写 match_* 列，B 站原始 bl_* 保持不变 */
export function saveMatchResult(
  musicId: string,
  meta: MetaCandidate,
  _manual: boolean,
  sourceTrack?: Track,
  scoreInfo?: MatchScoreInfo,
): void {
  if (!isValidMatchSource(meta.source)) return
  writeMatch(musicId, MATCH_AUTO, {
    title: meta.title, artist: meta.artist, cover: meta.cover ?? '', source: meta.source,
    songId: meta.songId,
    score: scoreInfo ?? videoMatchScore(),
    coverSource: meta.source,
    coverSourceUrl: platformSongUrl(meta.source, meta.songId),
    seed: sourceTrack,
  })
  consumePendingCandidate(musicId)
}

/** 展示名统一收敛：used_* > 曲库匹配 > B 站原始；歌手不回退 UP 主名 */
function displayNames(row: any, matched: boolean): { title: string; artist: string } {
  return {
    title: row.used_title || (matched ? row.match_title : null) || row.title || '',
    artist: row.used_artist || (matched ? row.match_artist : null) || '',
  }
}

/** 一行 music 转成展示用 meta；没有匹配也没有手写名字时返回 undefined */
function toTrackMeta(row: any): TrackMeta | undefined {
  const matched = isMatchedStatus(row.match_status) && isValidMatchSource(row.match_source)
  const hasUsed = Boolean(row.used_title || row.used_artist)
  if (!matched && !hasUsed) return undefined
  const names = displayNames(row, matched)
  return {
    ...names,
    // 封面同样优先 song_cache 的 used_cover（已含 match_cover > bl_cover，且支持手动覆盖）
    cover: row.used_cover || (matched ? row.match_cover : null) || row.cover,
    source: matched ? String(row.match_source).toLowerCase() as TrackMeta['source'] : 'bilibili',
    songId: matched ? row.song_id || undefined : undefined,
    manual: Number(row.match_status) === MATCH_MANUAL,
    confirmed: Number(row.match_status) === MATCH_MANUAL,
  }
}

/** 读取该曲的生效展示 meta（used_* > match_* > bl_*），本地已有结果直接复用、不走网络 */
export function getMeta(musicId: string): TrackMeta | undefined {
  const row = rowFor(musicId)
  return row ? toTrackMeta(row) : undefined
}

/** 导出全部已匹配曲目的 meta 镜像，键为 bvid:cid；供 hydrate / 备份使用 */
export function getMetaOverrides(): Record<string, TrackMeta> {
  const rows = db.prepare(`
    SELECT m.* FROM music m
    LEFT JOIN song_cache sc ON sc.cid = m.cid
    WHERE m.match_status IN (2, 3)
       OR sc.used_title IS NOT NULL OR sc.used_artist IS NOT NULL
  `).all() as any[]
  const out: Record<string, TrackMeta> = {}
  for (const raw of rows) {
    const row = musicView(raw)
    const meta = toTrackMeta(row)
    if (meta) out[row.music_id] = meta
  }
  return out
}

/* ==================== lyrics：每个 cid 一行，bl_* 字幕 + source_* 平台歌词 ==================== */

const PLATFORM_SOURCES = ['qq', 'netease', 'kugou']
/**
 * 把任意来源字符串归一到合法槽位来源：manual/imported/三平台原样保留；
 * bilibili 及其别名归为 bilibili_subtitle；其余未知来源一律归为 search。
 */
function normalizeLyricsSource(source: string): string {
  if (source === 'manual' || source === 'imported' || PLATFORM_SOURCES.includes(source)) return source
  if (source === 'bilibili' || source === 'bilibili_subtitle') return 'bilibili_subtitle'
  return 'search'
}

/** 单条歌词候选：含来源 / 置信度 / 正文 / URL / songId / 格式，以及是否为生效槽位 */
interface LyricCandidate {
  source: string
  confidence: number
  content: string
  source_url: string
  song_id: string
  format: string
  /** 是否为 priority 指定的生效槽位 */
  active: boolean
}

/** 读取某曲的歌词候选：字幕取 bl_*，平台歌词取 source_*，priority 指定的槽位排在最前 */
function lyricRows(musicId: string): LyricCandidate[] {
  const cid = findMusicId(musicId)
  if (!cid) return []
  const row = db.prepare('SELECT * FROM lyrics WHERE cid = ?').get(cid) as any
  if (!row) return []
  const active = activeSlot(row)
  const out: LyricCandidate[] = []
  if (row.source_content) {
    const unpacked = unpackSourceContent(row.source_content)
    if (unpacked) {
      out.push({
        source: unpacked.source || 'search',
        confidence: unpacked.confidence,
        content: JSON.stringify(unpacked.lyric),
        source_url: unpacked.sourceUrl,
        song_id: unpacked.songId,
        format: row.source_format,
        active: active === 2,
      })
    }
  }
  if (hasBiliSubtitle(row)) {
    out.push({
      source: 'bilibili_subtitle',
      confidence: 0.8,
      content: row.bl_content,
      source_url: '',
      song_id: '',
      format: row.bl_format,
      active: active === 1,
    })
  }
  return out.sort((a, b) => Number(b.active) - Number(a.active))
}

/** 历史空字幕字段统一成显式 None；真实字幕不动 */
function normalizeLyricsNone(): number {
  const rows = db.prepare(`
    SELECT cid, bl_format, bl_content FROM lyrics
    WHERE bl_format = '' OR bl_content = ''
  `).all() as any[]
  return db.transaction(() => {
    let updated = 0
    for (const row of rows) {
      const nextFormat = noneOr(row.bl_format)
      const nextContent = noneOr(row.bl_content)
      if (nextFormat === row.bl_format && nextContent === row.bl_content) continue
      db.prepare('UPDATE lyrics SET bl_format = ?, bl_content = ? WHERE cid = ?')
        .run(nextFormat, nextContent, row.cid)
      updated += 1
    }
    return updated
  })()
}

/** 确保 lyrics 行存在：bl_* 入库即写，无字幕写 None；不修改已有歌词或优先级 */
export function ensureLyrics(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid || db.prepare('SELECT 1 FROM lyrics WHERE cid = ?').get(cid)) return
  const now = Date.now()
  db.prepare(`
    INSERT INTO lyrics (cid, bl_format, bl_content, source_format, source_content, priority, created_at, updated_at)
    VALUES (?, ?, ?, '', '', 0, ?, ?)
  `).run(cid, LYRICS_NONE, LYRICS_NONE, now, now)
}

/** 取消生效歌词但不删除已有槽位（priority=0） */
export function deactivateLyrics(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  const row = db.prepare('SELECT priority FROM lyrics WHERE cid = ?').get(cid) as any
  if (!row || Number(row.priority) === 0) return
  db.prepare('UPDATE lyrics SET priority = 0, updated_at = ? WHERE cid = ?').run(Date.now(), cid)
}

/**
 * 把一条歌词写入 source_* 平台槽（manual/imported/三平台），不动 bl_* 字幕槽。
 * 无 lyrics 行时先建行；槽位选择：手动/无现存歌词/当前生效是字幕槽时写槽1，否则写槽2，
 * 避免手动歌词覆盖先前的搜索歌词。confidence 缺省按来源给（搜索/平台 0.9、导入 0.8、其他 0）。
 */
export function saveLyrics(
  musicId: string,
  source: string,
  lyric: LyricData,
  isManual = false,
  _language = '',
  confidence?: number,
  songId = '',
  sourceUrl = '',
): void {
  if (!musicId || !lyric?.lines?.length) return
  const cid = resolveMusicId(musicId, {
    title: (lyric as any).title, artist: (lyric as any).artist,
  })
  const now = Date.now()
  const src = normalizeLyricsSource(source)
  const conf = confidence ?? (src === 'search' || PLATFORM_SOURCES.includes(src) ? 0.9 : src === 'imported' ? 0.8 : 0)
  const manual = isManual || src === 'manual'
  const existing = db.prepare('SELECT * FROM lyrics WHERE cid = ?').get(cid) as any

  if (src === 'bilibili_subtitle') {
    const content = JSON.stringify(lyric)
    // 字幕落 bl_*；没有平台歌词 / 手动指定字幕 / 当前就用字幕时激活（1），
    // 已有生效的平台歌词则保持激活源不变，避免新抓字幕覆盖用户选的曲库歌词
    const slot: 1 | 2 = (manual || !existing?.source_content || activeSlot(existing) === 1) ? 1 : 2
    if (existing) {
      if (existing.bl_content === content && Number(existing.priority) === slot) return
      db.prepare(`
        UPDATE lyrics SET bl_format = 'lrc', bl_content = ?, priority = ?, updated_at = ?
        WHERE cid = ?
      `).run(content, slot, now, cid)
    } else {
      db.prepare(`
        INSERT INTO lyrics (cid, bl_format, bl_content, source_format, source_content, priority, created_at, updated_at)
        VALUES (?, 'lrc', ?, '', '', ?, ?, ?)
      `).run(cid, content, slot, now, now)
    }
    return
  }

  // 平台歌词落 source_*，source_format 存格式（lrc），来源名打包进 source_content._source
  const packed = packSourceContent(lyric, src, sourceUrl, songId, conf, manual)
  if (existing) {
    if (existing.source_content === packed && Number(existing.priority) === 2) return
    db.prepare(`
      UPDATE lyrics SET source_format = 'lrc', source_content = ?, priority = 2, updated_at = ? WHERE cid = ?
    `).run(packed, now, cid)
  } else {
    db.prepare(`
      INSERT INTO lyrics (cid, bl_format, bl_content, source_format, source_content, priority, created_at, updated_at)
      VALUES (?, ?, ?, 'lrc', ?, 2, ?, ?)
    `).run(cid, LYRICS_NONE, LYRICS_NONE, packed, now, now)
  }
}

/** 低置信兜底开关：关闭后低置信平台歌词不生效 */
function lowConfidenceAllowed(confidence: number): boolean {
  if (settingsFileStore.getSettings().lyricsLowConfidenceFallback !== false) return true
  const t = settingsFileStore.getSettings().lyricsConfidenceThreshold ?? DEFAULT_LYRICS_CONFIDENCE_THRESHOLD
  return confidence >= t
}

/**
 * 按 priority 指定的槽位选生效歌词：priority=0 视为无歌词。
 * 若生效槽因低置信被设置过滤，退回另一个槽位（有字幕时用字幕兜底）。
 */
function pickCandidate(musicId: string): LyricCandidate | undefined {
  const cid = findMusicId(musicId)
  if (!cid) return undefined
  const row = db.prepare('SELECT priority FROM lyrics WHERE cid = ?').get(cid) as any
  if (!row || activeSlot(row) === 0) return undefined
  return lyricRows(musicId)
    .filter((r) => r.source === 'bilibili_subtitle' || lowConfidenceAllowed(r.confidence))[0]
}

/** 按生效优先级取当前应显示的歌词正文；无有效歌词返回 undefined */
export function pickLyrics(musicId: string): LyricData | undefined {
  try {
    const row = pickCandidate(musicId)
    if (!row) return undefined
    const lyric = JSON.parse(row.content) as LyricData
    return lyric?.lines?.length ? lyric : undefined
  } catch {
    return undefined
  }
}

/** 同 pickLyrics，但额外带出来源 / 置信度 / 来源 URL，供匹配详情展示 */
export function pickLyricsDetailed(musicId: string): { lyric: LyricData; source: string; confidence: number; sourceUrl: string } | undefined {
  const row = pickCandidate(musicId)
  if (!row) return undefined
  try {
    const lyric = JSON.parse(row.content) as LyricData
    if (!lyric?.lines?.length) return undefined
    return { lyric, source: row.source, confidence: row.confidence, sourceUrl: row.source_url }
  } catch {
    return undefined
  }
}

/** 清除歌词：只置空 source_*；入库抓到的 bl_* 字幕是原始数据，不动。生效槽回退到字幕（无字幕则 0） */
export function clearLyrics(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  ensureLyrics(musicId)
  const row = db.prepare('SELECT bl_format, bl_content FROM lyrics WHERE cid = ?').get(cid) as any
  const priority = hasBiliSubtitle(row) ? 1 : 0
  db.prepare(`
    UPDATE lyrics SET source_format = '', source_content = '', priority = ?, updated_at = ?
    WHERE cid = ?
  `).run(priority, Date.now(), cid)
}

/** 信息选择里明确选中的歌词源：直接把 priority 设为对应槽位（1 字幕 / 2 平台歌词） */
export function selectLyricsSource(musicId: string, source: string): void {
  const cid = findMusicId(musicId)
  if (!cid || !source) return
  const chosen = normalizeLyricsSource(source)
  const row = db.prepare('SELECT * FROM lyrics WHERE cid = ?').get(cid) as any
  if (!row) return
  if (chosen === 'bilibili_subtitle') {
    if (!hasBiliSubtitle(row) || Number(row.priority) === 1) return
    db.prepare(`UPDATE lyrics SET priority = 1, updated_at = ? WHERE cid = ?`).run(Date.now(), cid)
  } else {
    if (!row.source_content || Number(row.priority) === 2) return
    db.prepare(`UPDATE lyrics SET priority = 2, updated_at = ? WHERE cid = ?`).run(Date.now(), cid)
  }
}

/** 列出该曲的全部歌词候选（字幕槽 + 平台槽），标注来源 / 置信度 / 是否生效，供歌词选择 UI */
export function listLyrics(musicId: string): { source: string; confidence: number; isManual: boolean; disabled: boolean; updatedAt: number }[] {
  const cid = findMusicId(musicId)
  if (!cid) return []
  const row = db.prepare('SELECT * FROM lyrics WHERE cid = ?').get(cid) as any
  if (!row) return []
  const slot = activeSlot(row)
  const activeSource = slot === 0 ? '' : slot === 1 ? 'bilibili_subtitle'
    : (unpackSourceContent(row.source_content)?.source || 'search')
  const out: { source: string; confidence: number; isManual: boolean; disabled: boolean; updatedAt: number }[] = []
  if (row.source_content) {
    const unpacked = unpackSourceContent(row.source_content)
    if (unpacked) {
      const src = unpacked.source || 'search'
      out.push({
        source: src, confidence: unpacked.confidence,
        isManual: unpacked.manual,
        disabled: activeSource !== src,
        updatedAt: row.updated_at,
      })
    }
  }
  if (hasBiliSubtitle(row)) {
    out.push({
      source: 'bilibili_subtitle', confidence: 0.8,
      isManual: false, disabled: activeSource !== 'bilibili_subtitle',
      updatedAt: row.updated_at,
    })
  }
  return out
}

/** 读取歌词库里指定来源的歌词，信息选择里直接复用已入库歌词 */
export function getLyricsBySource(musicId: string, source: string): { lyric: LyricData; songId: string; sourceUrl: string } | undefined {
  const cid = findMusicId(musicId)
  if (!cid) return undefined
  const row = db.prepare('SELECT * FROM lyrics WHERE cid = ?').get(cid) as any
  if (!row) return undefined
  const chosen = normalizeLyricsSource(source)
  let raw: string | undefined
  let songId = ''
  let sourceUrl = ''
  if (chosen === 'bilibili_subtitle') {
    raw = hasBiliSubtitle(row) ? row.bl_content : undefined
  } else if (row.source_content) {
    // 来源从 source_content._source 读
    const unpacked = unpackSourceContent(row.source_content)
    if (unpacked && unpacked.source === chosen) {
      raw = JSON.stringify(unpacked.lyric)
      songId = unpacked.songId
      sourceUrl = unpacked.sourceUrl
    }
  }
  if (!raw) return undefined
  try {
    const lyric = JSON.parse(raw) as LyricData
    return lyric?.lines?.length ? { lyric, songId, sourceUrl } : undefined
  } catch {
    return undefined
  }
}

/** 按 priority 指定的生效槽位导出歌词缓存，供渲染层恢复状态 */
export function getLyricsCache(): Record<string, LyricData> {
  const rows = db.prepare(`
    SELECT m.bvid, m.cid, l.priority, l.bl_content, l.source_format, l.source_content
    FROM lyrics l JOIN music m ON m.cid = l.cid
  `).all() as any[]
  const out: Record<string, LyricData> = {}
  for (const r of rows) {
    const key = `${r.bvid}:${r.cid}`
    if (out[key]) continue
    try {
      const slot = activeSlot(r)
      const parsed = slot === 2
        ? unpackSourceContent(r.source_content)?.lyric
        : slot === 1 && hasBiliSubtitle(r) ? JSON.parse(r.bl_content) as LyricData : undefined
      if (parsed?.lines?.length) out[key] = parsed
    } catch { /* 坏记录跳过 */ }
  }
  return out
}

/** 备份导入用：整表写入 lyricsCache 镜像（id → 歌词数据） */
export function setLyricsCache(map: Record<string, LyricData>): void {
  const run = db.transaction((entries: [string, LyricData][]) => {
    for (const [id, lyric] of entries) {
      if (!lyric?.lines?.length) continue
      const cid = findMusicId(id)
      if (!cid) continue
      const row = db.prepare('SELECT * FROM lyrics WHERE cid = ?').get(cid) as any
      const src = normalizeLyricsSource(lyric.source ?? 'netease')
      if (src === 'bilibili_subtitle') {
        saveLyrics(id, src, lyric, true)
      } else {
        const unpacked = row?.source_content ? unpackSourceContent(row.source_content) : undefined
        saveLyrics(id, src, lyric, true, '', undefined,
          unpacked?.songId ?? '', unpacked?.sourceUrl ?? '')
      }
    }
  })
  run(Object.entries(map ?? {}))
}

/* ==================== 匹配候选 / 批量重匹配 ==================== */

export function savePendingCandidate(musicId: string, candidate: unknown): void {
  const cid = resolveMusicId(musicId)
  const row = musicRowByCid(cid)
  const next = nextExtraJson(row, { pendingCandidate: candidate ?? null })
  if (row.extra_json === next && Number(row.match_status) === 1) return
  db.prepare('UPDATE music SET match_status = 1, extra_json = ?, updated_at = ? WHERE cid = ?')
    .run(next, Date.now(), cid)
}

/** 丢弃待确认候选：清空 extra_json.pendingCandidate 并把 match_status 归 0（未匹配） */
export function clearPendingCandidate(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  const row = musicRowByCid(cid)
  if (!pendingCandidateOf(row)) return
  db.prepare('UPDATE music SET match_status = 0, extra_json = ?, updated_at = ? WHERE cid = ?')
    .run(nextExtraJson(row, { pendingCandidate: null }), Date.now(), cid)
}

/** 消费待确认候选：只清 extra_json.pendingCandidate，不改 match_status（确认采纳后调用） */
export function consumePendingCandidate(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  const row = musicRowByCid(cid)
  if (!pendingCandidateOf(row)) return
  db.prepare('UPDATE music SET extra_json = ? WHERE cid = ?')
    .run(nextExtraJson(row, { pendingCandidate: null }), cid)
}

/**
 * 批量重匹配的目标 id 列表：先筛出未有效匹配的曲目；
 * mode=unmatched 返回全部未匹配，lowConfidence 只返回其中留有低置信候选的。
 */
export function listRematchTargets(mode: 'unmatched' | 'lowConfidence'): string[] {
  const rows = db.prepare('SELECT * FROM music').all() as any[]
  return rows
    .filter((row) => {
      const pending = Boolean(pendingCandidateOf(row) && pendingCandidateOf(row) !== 'null')
      const unmatched = !isMatchedStatus(row.match_status) || !isValidMatchSource(row.match_source)
      return unmatched && (mode === 'unmatched' || pending)
    })
    .map(toExternalMusicId)
}

/* ==================== playlists ==================== */

/** 曲目行映射：matched=标题/歌手用匹配值；coverMatched=封面是否优先 match_cover */
function mapTrackRow(r: any, matched: boolean, coverMatched = matched): Track {
  const row = musicView(r)
  const names = displayNames(row, matched)
  return {
    id: row.music_id, bvid: row.bvid, cid: row.cid,
    ...names,
    cover: coverMatched ? (row.match_cover || row.cover) : row.cover,
    duration: row.duration, page: row.page,
  }
}

/** 从 cids_json 解析有序 cid 数组（SQL 查询不保证顺序，应用层按此顺序重排） */
function parseCids(raw: unknown): number[] {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!Array.isArray(value)) return []
    return value.map(Number).filter((cid) => Number.isFinite(cid) && cid > 0)
  } catch {
    return []
  }
}

/** 单曲按 cid 组装为展示用 Track：标题/歌手/封面优先读 song_cache */
function trackFromCid(cid: number, matched: boolean, coverMatched: boolean): Track | undefined {
  const raw = musicRowByCid(cid)
  if (!raw) return undefined
  const row = musicView(raw)
  const rowMatched = matched && isMatchedStatus(row.match_status) && isValidMatchSource(row.match_source)
  const track = mapTrackRow(raw, rowMatched, coverMatched && rowMatched)
  // song_cache 是全局展示快照：used_* 非空直接覆盖；空则保留 mapTrackRow 的回退结果
  const cache = songCacheRow(cid)
  if (cache?.used_title) track.title = cache.used_title
  if (cache?.used_artist) track.artist = cache.used_artist
  if (cache?.used_cover) track.cover = cache.used_cover
  return track
}

/** 读取全部歌单：cids_json 决定成员与顺序，曲目展示名按 song_cache 覆盖 */
export function getPlaylists(): Playlist[] {
  const heads = db.prepare(`
    SELECT * FROM playlists ORDER BY created_at ASC, client_id ASC
  `).all() as any[]
  return heads.map((h) => {
    const type = playlistTypeName(Number(h.type))
    const matched = type === 'my'
    const coverMatched = matched && settingsFileStore.getSettings().myPlaylistMatchCoverFirst !== false
    const cids = parseCids(h.cids_json)
    const tracks: Track[] = []
    const seen = new Set<number>()
    for (const cid of cids) {
      if (seen.has(cid)) continue
      seen.add(cid)
      const track = trackFromCid(cid, matched, coverMatched)
      if (track) tracks.push(track)
    }
    return {
      id: h.client_id,
      name: h.playlist_name,
      tracks,
      createdAt: h.created_at,
      updatedAt: h.updated_at,
      source: h.source === 'bilibili' ? 'bilibili' : 'local',
      type,
      ...(h.bili_fav_id != null ? { biliFavId: Number(h.bili_fav_id) } : {}),
    }
  })
}

/** 整份替换歌单；音乐主数据、song_cache、歌词、播放历史都不随歌单删除 */
export function setPlaylists(playlists: Playlist[]): void {
  const run = db.transaction((list: Playlist[]) => {
    db.prepare('DELETE FROM playlists').run()
    const insertPlaylist = db.prepare(`
      INSERT INTO playlists
        (client_id, playlist_name, type, source, bili_fav_id, cids_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const pl of list ?? []) {
      const now = pl.updatedAt || Date.now()
      const type = pl.type ?? (pl.source === 'bilibili' ? 'favorites' : 'my')
      const seen = new Set<number>()
      const cids: number[] = []
      for (const track of pl.tracks ?? []) {
        const cid = upsertMusic(track)
        if (seen.has(cid)) continue
        seen.add(cid)
        cids.push(cid)
      }
      insertPlaylist.run(
        pl.id, pl.name, playlistTypeCode(type, pl.source), pl.source ?? 'local',
        pl.biliFavId != null ? String(pl.biliFavId) : null, JSON.stringify(cids),
        pl.createdAt || now, now,
      )
    }
  })
  run(playlists ?? [])
  // 歌单是低频写入：主动 checkpoint，外部直接打开 bbsound.db 也能立即看到
  db.pragma('wal_checkpoint(PASSIVE)')
}

/* ==================== 手动更改信息 / 清除匹配 ==================== */

/** 信息选择落库：曲库候选写 match_*，手写名字写 extra_json + 歌单项 */
export function applyInfoSelection(musicId: string, input: InfoSelectionInput): void {
  const existing = rowFor(musicId)
  const bvid = existing?.bvid ?? splitMusicId(musicId).bvid
  const fallbackUrl = biliVideoUrl(bvid, existing?.page)
  const s = input.sources ?? {}
  const coverSource = s.coverSource ?? 'bilibili'
  const coverSourceUrl = s.coverSourceUrl ?? fallbackUrl
  const candidate = input.candidate
  if (candidate && isValidMatchSource(candidate.source)) {
    writeMatch(musicId, MATCH_MANUAL, {
      title: candidate.title, artist: candidate.artist, cover: candidate.cover ?? '',
      source: candidate.source, songId: candidate.songId,
      // 手动确认与 confirmMatch 一致写 videoMatchScore，避免沿用旧的自动匹配分数
      score: videoMatchScore(), matchedAt: Date.now(),
      coverSource, coverSourceUrl,
    })
    consumePendingCandidate(musicId)
    return
  }
  // 没选曲库候选：手写名字写进 song_cache（全局展示快照），match_* / match_status 保持原样
  const cid = resolveMusicId(musicId)
  const row = musicRowByCid(cid)
  db.prepare(`
    UPDATE music SET extra_json = ?, match_status = CASE WHEN match_status = 1 THEN 0 ELSE match_status END,
      updated_at = ? WHERE cid = ?
  `).run(
    nextExtraJson(row, {
      coverSource, coverSourceUrl,
      pendingCandidate: null,
    }),
    Date.now(), cid,
  )
  // song_cache 由 SongCacheService 在本方法返回后统一刷新
}

/** 清除匹配 = 纯本地删除匹配信息；封面来源回退到 B 站视频自身数据 */
export function clearMeta(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  const row = musicRowByCid(cid)
  const coverUrl = biliVideoUrl(row.bvid, row.page)
  db.prepare(`
    UPDATE music SET
      match_status = 0, match_title = NULL, match_artist = NULL, match_cover = NULL,
      match_source = NULL, match_source_url = NULL,
      match_score = ?,
      extra_json = ?, updated_at = ?
    WHERE cid = ?
  `).run(
    JSON.stringify(videoMatchScore()),
    nextExtraJson(row, {
      songId: null, coverSource: 'bilibili',
      coverSourceUrl: coverUrl, pendingCandidate: null, matchedAt: null,
    }),
    Date.now(), cid,
  )
  // song_cache 由 SongCacheService 在清除匹配后统一回退
}

/** 读取经 musicView 映射的 music 行，供匹配详情 / 单曲重匹配使用 */
export function getMusicRow(musicId: string): ReturnType<typeof musicView> | undefined {
  return rowFor(musicId)
}

/** 修正单曲时长（历史上误写成合集总时长时用），四舍五入后写入 */
export function updateMusicDuration(musicId: string, duration: number): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  const row = musicRowByCid(cid)
  const next = Math.round(duration)
  if (row && Number(row.bl_duration) === next) return
  db.prepare('UPDATE music SET bl_duration = ?, updated_at = ? WHERE cid = ?')
    .run(next, Date.now(), cid)
}

/** 把待确认候选转为人工确认：采纳候选写 match_*，status 置 3，清候选 */
export function confirmMatch(musicId: string): void {
  const cid = findMusicId(musicId)
  if (!cid) return
  const row = musicRowByCid(cid)
  const pending = pendingCandidateOf(row)
  if (Number(row.match_status) === 1 && pending) {
    const candidate = parseJson(pending) as unknown as MetaCandidate
    if (candidate && isValidMatchSource(candidate.source) && candidate.title) {
      writeMatch(musicId, MATCH_MANUAL, {
        title: candidate.title, artist: candidate.artist, cover: candidate.cover ?? '',
        source: candidate.source, songId: candidate.songId,
        score: videoMatchScore(), matchedAt: Date.now(),
        coverSource: candidate.source,
        coverSourceUrl: platformSongUrl(candidate.source, candidate.songId),
      })
      consumePendingCandidate(musicId)
      return
    }
  }
  const extra = nextExtraJson(row, { matchedAt: parseJson(row.extra_json).matchedAt ?? Date.now() })
  db.prepare(`
    UPDATE music SET match_status = CASE WHEN match_status >= 2 THEN 3 ELSE match_status END,
      extra_json = ?, updated_at = ? WHERE cid = ?
  `).run(extra, Date.now(), cid)
}

/** 读取 B 站原始信息（bl_*），不套用任何匹配 / 清洗覆盖，供「查看原始信息」使用 */
export function getRawMusic(musicId: string): { bvid: string; cid: number; title: string; artist: string; cover: string } | undefined {
  const row = rowFor(musicId)
  if (!row) return undefined
  return {
    bvid: row.bvid, cid: row.cid,
    title: row.title, artist: row.artist, cover: row.cover,
  }
}

/* ==================== play_history ==================== */

/** 播放流水的展示字段优先读 song_cache 快照，再回退 music */
export function listPlayHistory(): PlayRecord[] {
  const rows = db.prepare(`
    SELECT h.id, m.bvid, m.cid, m.page, m.bl_duration, m.match_title, m.match_artist,
           m.match_cover, m.bl_title, m.bl_up, m.bl_cover, m.extra_json,
           m.match_status, m.match_source, h.played_at,
           sc.used_title, sc.used_artist, sc.used_cover
    FROM play_history h JOIN music m ON m.cid = h.cid
    LEFT JOIN song_cache sc ON sc.cid = m.cid
    ORDER BY h.played_at DESC
  `).all() as any[]
  return rows.map((r) => {
    const extra = parseJson(r.extra_json)
    const coverSource = extra.coverSource
    const validMatch = isMatchedStatus(r.match_status) && isValidMatchSource(r.match_source)
    const coverFromMatch = isMatchSource(coverSource)
      && settingsFileStore.getSettings().myPlaylistMatchCoverFirst !== false
    return {
      id: String(r.id),
      trackId: `${r.bvid}:${r.cid}`,
      title: r.used_title || (validMatch ? r.match_title : null) || r.bl_title,
      artist: r.used_artist || (validMatch ? r.match_artist : null) || '',
      cover: r.used_cover || (coverFromMatch && r.match_cover ? r.match_cover : r.bl_cover),
      playedAt: r.played_at,
      duration: r.bl_duration,
      page: r.page,
    }
  })
}

/** 追加一条有效播放记录（关联 cid），同一曲目去重由 PlayHistoryService 在调用前完成 */
export function appendPlayHistory(record: PlayRecord): void {
  const musicId = record.trackId || record.id
  const cid = resolveMusicId(musicId, {
    title: record.title, artist: record.artist, cover: record.cover,
    duration: record.duration, page: record.page,
  })
  db.prepare('INSERT INTO play_history (cid, played_at) VALUES (?, ?)')
    .run(cid, record.playedAt || Date.now())
}

/** 清空全部播放历史 */
export function clearPlayHistory(): void {
  db.prepare('DELETE FROM play_history').run()
}

/** 备份导入 / 回滚用：整表替换播放历史 */
export function replacePlayHistory(records: PlayRecord[]): void {
  const run = db.transaction((list: PlayRecord[]) => {
    db.prepare('DELETE FROM play_history').run()
    for (const r of list) appendPlayHistory(r)
  })
  run(records ?? [])
}

/* ==================== 备份导出 / 导入 ==================== */

export interface MusicRow {
  music_id: string
  bvid: string
  cid: number
  page: number
  bl_title: string
  bl_up: string
  bl_cover: string
  bl_duration: number
  clean_confidence: number
  cleaned_title: string | null
  match_status: number
  match_score: string | null
  match_source: string | null
  match_source_url: string | null
  match_title: string | null
  match_artist: string | null
  match_cover: string | null
  extra_json: string
  created_at: number
  updated_at: number
}

/** 备份导出的歌词行：bl_* 字幕槽 + source_* 平台槽同行，priority 生效开关 */
export interface LyricRow {
  cid: number
  bl_format: string
  bl_content: string
  source_format: string
  source_content: string
  priority: number
  created_at: number
  updated_at: number
}

/** 备份导出的歌单行：含歌单元数据与有序曲目 items */
export interface PlaylistRow {
  playlist_id: string
  playlist_name: string
  source: string
  type: string
  bili_fav_id: number | null
  created_at: number
  updated_at: number
  items: { music_id: string; sort_order: number; used_title: string | null; used_artist: string | null; used_cover: string | null }[]
}

/** 导出全部歌单（含有序曲目及每曲展示 / 匹配信息）为可备份结构 */
export function exportPlaylistRows(): PlaylistRow[] {
  const heads = db.prepare('SELECT * FROM playlists ORDER BY created_at ASC, client_id ASC').all() as any[]
  return heads.map((h) => {
    const cids = parseCids(h.cids_json)
    const items: PlaylistRow['items'] = []
    cids.forEach((cid, index) => {
      const raw = musicRowByCid(cid)
      if (!raw) return
      const cache = songCacheRow(cid)
      items.push({
        music_id: toExternalMusicId(raw), sort_order: index,
        used_title: cache?.used_title ?? null,
        used_artist: cache?.used_artist ?? null,
        used_cover: cache?.used_cover ?? null,
      })
    })
    return {
      playlist_id: h.client_id,
      playlist_name: h.playlist_name,
      source: h.source,
      type: playlistTypeName(Number(h.type)) ?? 'my',
      bili_fav_id: h.bili_fav_id != null ? Number(h.bili_fav_id) : null,
      created_at: h.created_at,
      updated_at: h.updated_at,
      items,
    }
  })
}

/** 导出全部 music 行为可备份结构 */
export function exportMusicRows(): MusicRow[] {
  return (db.prepare('SELECT * FROM music ORDER BY bvid, cid').all() as any[]).map((r) => ({
    ...musicView(r),
    bvid: r.bvid, cid: r.cid,
  }))
}

/** 歌词整表导出：bl_*（B站字幕）与 source_*（平台/手动歌词）同处一行，整行备份，不按槽位拆分 */
export function exportLyricRows(): LyricRow[] {
  const rows = db.prepare('SELECT * FROM lyrics ORDER BY cid').all() as any[]
  return rows.map((r) => ({
    cid: r.cid, bl_format: r.bl_format, bl_content: r.bl_content,
    source_format: r.source_format, source_content: r.source_content,
    priority: r.priority, created_at: r.created_at, updated_at: r.updated_at,
  }))
}

/** 导入行数据（事务由本函数包裹） */
export function importRows(data: {
  playlists?: PlaylistRow[]
  music?: MusicRow[]
  lyrics?: LyricRow[]
  strategy: 'overwrite' | 'merge' | 'skip'
}): { imported: Record<string, number>; skipped: Record<string, number> } {
  const imported: Record<string, number> = { playlists: 0, music: 0, lyrics: 0 }
  const skipped: Record<string, number> = { playlists: 0, music: 0, lyrics: 0 }
  const strategy = data.strategy
  const run = db.transaction(() => {
    if (data.music?.length) {
      for (const row of data.music) {
        const { cid } = splitMusicId(row.music_id)
        const exists = musicRowByCid(cid)
        if (exists && strategy === 'skip') { skipped.music++; continue }
        const merging = strategy === 'merge' && Boolean(exists)
        const extraJson = merging ? ((exists as any).extra_json ?? '{}') : (row.extra_json ?? '{}')
        resolveMusicId(row.music_id, {
          title: row.bl_title, artist: row.bl_up, cover: row.bl_cover,
          duration: row.bl_duration, page: row.page,
        })
        db.prepare(`
          UPDATE music SET
            bvid=?, page=?, bl_title=?, bl_up=?, bl_cover=?, bl_duration=?,
            clean_confidence=?, cleaned_title=?, match_status=?, match_score=?,
            match_source=?, match_source_url=?, match_title=?, match_artist=?, match_cover=?,
            extra_json=?, updated_at=?
          WHERE cid=?
        `).run(
          row.bvid, row.page ?? 1,
          merging ? (exists as any).bl_title : (row.bl_title ?? ''),
          merging ? (exists as any).bl_up : (row.bl_up ?? ''),
          merging ? (exists as any).bl_cover : (row.bl_cover ?? ''),
          row.bl_duration ?? 0, row.clean_confidence ?? 0, row.cleaned_title ?? null,
          row.match_status ?? 0, row.match_score ?? null, row.match_source ?? null,
          row.match_source_url ?? null, row.match_title ?? null, row.match_artist ?? null,
          row.match_cover ?? null, extraJson, Date.now(), cid,
        )
        imported.music++
      }
    }
    if (data.playlists?.length) {
      for (const pl of data.playlists) {
        const exists = db.prepare('SELECT * FROM playlists WHERE client_id = ?').get(pl.playlist_id) as any
        if (exists && strategy === 'skip') { skipped.playlists++; continue }
        // 备份项按 sort_order 升序还原为有序 cid 数组，写入 cids_json
        const sorted = [...(pl.items ?? [])].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
        const cids: number[] = []
        const seen = new Set<number>()
        for (const item of sorted) {
          const cid = resolveMusicId(item.music_id)
          if (seen.has(cid)) continue
          seen.add(cid)
          cids.push(cid)
          // 备份里的 used_* 还原到全局展示快照（走唯一低层写入口，无变化不 UPDATE）
          if (item.used_title || item.used_artist || item.used_cover) {
            writeSongCache(cid, {
              title: item.used_title ?? null, artist: item.used_artist ?? null,
              cover: item.used_cover ?? null,
            })
          }
        }
        const cidsJson = JSON.stringify(cids)
        if (exists && strategy === 'overwrite') {
          db.prepare(`
            UPDATE playlists SET playlist_name=?, type=?, source=?, bili_fav_id=?, cids_json=?, updated_at=?
            WHERE client_id=?
          `).run(
            pl.playlist_name, playlistTypeCode(pl.type, pl.source), pl.source ?? 'local',
            pl.bili_fav_id != null ? String(pl.bili_fav_id) : null, cidsJson, pl.updated_at, pl.playlist_id,
          )
        } else if (!exists) {
          db.prepare(`
            INSERT INTO playlists (client_id, playlist_name, type, source, bili_fav_id, cids_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            pl.playlist_id, pl.playlist_name, playlistTypeCode(pl.type, pl.source), pl.source ?? 'local',
            pl.bili_fav_id != null ? String(pl.bili_fav_id) : null, cidsJson, pl.created_at, pl.updated_at,
          )
        }
        imported.playlists++
      }
    }
    if (data.lyrics?.length) {
      for (const row of data.lyrics) {
        const cid = resolveMusicId(String(row.cid))
        const exists = db.prepare('SELECT 1 FROM lyrics WHERE cid = ?').get(cid)
        if (exists && strategy === 'skip') { skipped.lyrics++; continue }
        db.prepare(`
          INSERT INTO lyrics (cid, bl_format, bl_content, source_format, source_content, priority, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(cid) DO UPDATE SET
            bl_format=excluded.bl_format, bl_content=excluded.bl_content,
            source_format=excluded.source_format, source_content=excluded.source_content,
            priority=excluded.priority, updated_at=excluded.updated_at
        `).run(
          cid, noneOr(row.bl_format), noneOr(row.bl_content),
          row.source_format ?? '', row.source_content ?? '', row.priority ?? 0,
          row.created_at ?? Date.now(), row.updated_at ?? Date.now(),
        )
        imported.lyrics++
      }
    }
  })
  run()
  return { imported, skipped }
}

/** 生成导入前回滚快照：歌单 / music / 歌词三表的当前全量数据 */
export function snapshotAll(): { playlists: PlaylistRow[]; music: MusicRow[]; lyrics: LyricRow[] } {
  return {
    playlists: exportPlaylistRows(),
    music: exportMusicRows(),
    lyrics: exportLyricRows(),
  }
}

/** 导入失败时从回滚快照整体恢复三表（事务内完成） */
export function restoreSnapshot(snap: ReturnType<typeof snapshotAll>): void {
  const history = db.prepare(`
    SELECT m.bvid, m.cid, h.played_at FROM play_history h JOIN music m ON m.cid = h.cid
  `).all() as { bvid: string; cid: number; played_at: number }[]
  const run = db.transaction(() => {
    db.prepare('DELETE FROM playlists').run()
    db.prepare('DELETE FROM song_cache').run()
    db.prepare('DELETE FROM lyrics').run()
    db.prepare('DELETE FROM play_history').run()
    db.prepare('DELETE FROM music').run()
    importRows({ ...snap, strategy: 'overwrite' })
    // 歌单内曲目的 used_* 已由 importRows 从 items 还原；歌单外曲目（只搜索/播放过）的
    // song_cache 行在删除后没有重建来源，这里按 music 当前状态兜底补建，避免回滚后展示名丢失
    // ensureSongCache 只在行不存在时建，不会覆盖上面已从歌单 items 还原的快照
    for (const row of db.prepare('SELECT cid FROM music').all() as { cid: number }[]) {
      const cache = songCacheRow(row.cid)
      if (cache) continue
      const music = musicRowByCid(row.cid)
      if (music) writeSongCache(row.cid, fallbackUsed(music))
    }
    const insert = db.prepare('INSERT INTO play_history (cid, played_at) VALUES (?, ?)')
    for (const h of history) {
      if (musicRowByCid(h.cid)) insert.run(h.cid, h.played_at)
    }
  })
  run()
}

/** bbsound.db 的实际落盘路径，供 UI 展示 / 排障 */
export function getDbPath(): string {
  return dbFile()
}
