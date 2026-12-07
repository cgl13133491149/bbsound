/**
 * 歌词匹配服务
 * 从网易云音乐搜索并匹配歌词，解析 LRC（行）/ QRC（逐字）/ 翻译 / 罗马音
 * 支持歌词搜索、编辑与时间轴偏移由渲染层处理，这里负责获取与解析
 *
 * @file lyrics.ts
 * @description 歌词 Provider：三源曲库搜索与候选打分、LRC/QRC/翻译/罗马音解析、歌词获取；不直接写业务数据库
 * @dependencies ../../bridge/types、../data/matchEngine、../data/matchConfig、../data/matchScoring、../system/errors、../data/settingsFile、../utils/httpFetch、../utils/cacheDir、node:fs、node:path、electron
 * @usedBy ipc.ts、data/services/songService.ts、data/services/lyricsService.ts
 * @note 曲库候选来自 QQ / 网易云 / 酷狗，采纳优先级 QQ > 网易 > 酷狗（同档分数内生效，否决/零分沉底）；歌词正文实际取 QQ 与网易云（酷狗回退网易云），歌词入库统一由 LyricsService 负责
 */
import type {
  LyricData, LyricLine, LyricWord, MatchScoreInfo, MetaCandidate,
} from '../../bridge/types'
import { extractSongInfoDetailed, type ExtractResult } from '../data/matchEngine'
import { isWhitelistArtist } from '../data/matchConfig'
import { scoreMatch } from '../data/matchScoring'
import { LyricsError } from '../system/errors'
import { settingsFileStore } from '../data/settingsFile'
import { httpFetch } from '../utils/httpFetch'
import { getAppDataDir } from '../utils/cacheDir'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

/** 解析 [mm:ss.xx] 时间戳为秒 */
function parseTime(tag: string): number {
  const parts = tag.split(':')
  const min = Number(parts[0]) || 0
  const sec = Number(parts[1]) || 0
  return min * 60 + sec
}

/**
 * LRC 里的制作信息行（作词 / 作曲 / 编曲 / 制作人…），不是歌词正文。
 * 之前这些行会被当成歌词显示出来，看起来就像「歌词瞎匹配」。
 */
const LRC_META_LINE =
  /^(?:作词|作曲|编曲|制作人|演唱|原唱|和声|混音|录音|母带|监制|统筹|企划|出品|发行|词|曲|词曲|OP|SP|Lyric(?:s)?|Lyrics?|Composer|Arranger|Producer|Mixed|Mastered|Vocal|Music|Words?|封面|歌词|字幕)\s*[:：]/i

/** 解析标准 LRC 文本为行数组 */
function parseLrc(lrc: string): { time: number; text: string }[] {
  const lines: { time: number; text: string }[] = []
  if (!lrc) return lines
  const timeTag = /\[(\d{1,3}:\d{2}(?:\.\d{1,3})?)\]/g
  for (const rawLine of lrc.split('\n')) {
    const tags = [...rawLine.matchAll(timeTag)]
    if (!tags.length) continue
    const text = rawLine.replace(timeTag, '').replace(/^\s+|\s+$/g, '')
    if (!text || LRC_META_LINE.test(text)) continue
    for (const tag of tags) {
      lines.push({ time: parseTime(tag[1]), text })
    }
  }
  return lines.sort((a, b) => a.time - b.time)
}

/** 解析 QRC 逐字格式为 LyricWord[]（形如 [00:12.11]字[00:12.50]词） */
function parseQrc(qrc: string): Map<number, LyricWord[]> {
  const result = new Map<number, LyricWord[]>()
  if (!qrc) return result
  const lineTimeTag = /\[(\d{1,3}:\d{2}(?:\.\d{1,3})?)\]/g
  const wordTimeTag = /<(\d{1,3}:\d{2}(?:\.\d{1,3})?)>/g
  for (const rawLine of qrc.split('\n')) {
    const lineTags = [...rawLine.matchAll(lineTimeTag)]
    if (!lineTags.length) continue
    for (const lineTag of lineTags) {
      const lineTime = parseTime(lineTag[1])
      // 取该行标签之后的正文
      const contentStart = lineTag.index! + lineTag[0].length
      const nextLineTag = rawLine.slice(contentStart).search(lineTimeTag)
      const content =
        nextLineTag === -1
          ? rawLine.slice(contentStart)
          : rawLine.slice(contentStart, contentStart + nextLineTag)
      const words: LyricWord[] = []
      const matches = [...content.matchAll(wordTimeTag)]
      for (let i = 0; i < matches.length; i++) {
        const time = parseTime(matches[i][1])
        const start = matches[i].index! + matches[i][0].length
        const end = i + 1 < matches.length ? matches[i + 1].index! : content.length
        const text = content.slice(start, end)
        if (text) words.push({ time, text })
      }
      if (words.length) result.set(lineTime, words)
    }
  }
  return result
}

/** 合并主歌词、翻译与逐字时间戳 */
function mergeLyrics(
  main: { time: number; text: string }[],
  translation: { time: number; text: string }[],
  qrc: Map<number, LyricWord[]>,
  romaji: { time: number; text: string }[],
): LyricLine[] {
  const translationMap = new Map(translation.map((l) => [Math.round(l.time * 100), l.text]))
  const romajiMap = new Map(romaji.map((l) => [Math.round(l.time * 100), l.text]))
  const lines: LyricLine[] = main.map((item, index) => {
    const key = Math.round(item.time * 100)
    const nextTime = index + 1 < main.length ? main[index + 1].time : item.time + 5
    return {
      time: item.time,
      endTime: nextTime,
      text: item.text,
      translation: translationMap.get(key),
      romaji: romajiMap.get(key),
      words: qrc.get(item.time),
    }
  })
  return lines
}

/** 网易云搜索结果里的一首歌的精简结构（id / 名称 / 歌手 / 时长 / 专辑） */
interface NeteaseSong {
  id: number
  name: string
  artists: { name: string }[]
  album?: { name?: string }
  alias?: string[]
  /** 毫秒；平台搜索结果偶尔不带 */
  duration?: number
  dt?: number
}

/** 从网易云搜索歌曲 */
async function searchNetease(keyword: string): Promise<NeteaseSong[]> {
  const url = `https://music.163.com/api/search/get/web?s=${encodeURIComponent(keyword)}&type=1&offset=0&limit=10`
  const res = await httpFetch(url, { headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' } })
  if (!res.ok) throw new LyricsError(`歌词搜索失败: ${res.status}`)
  const data = (await res.json()) as {
    result?: { songs?: NeteaseSong[] }
  }
  return data.result?.songs ?? []
}

/** 从网易云获取歌词详情 */
async function getNeteaseLyric(songId: number): Promise<{
  lrc: string
  tlyric: string
  klyric: string
  romaji: string
}> {
  const url = `https://music.163.com/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1`
  const res = await httpFetch(url, { headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' } })
  if (!res.ok) throw new LyricsError(`获取歌词失败: ${res.status}`)
  const data = (await res.json()) as {
    lrc?: { lyric: string }
    tlyric?: { lyric: string }
    klyric?: { lyric: string }
    roma?: { lyric: string }
  }
  return {
    lrc: data.lrc?.lyric ?? '',
    tlyric: data.tlyric?.lyric ?? '',
    klyric: data.klyric?.lyric ?? '',
    romaji: data.roma?.lyric ?? '',
  }
}

/** 清理 B 站标题里的搜索高亮标签与常见干扰词 */
export function cleanTrackTitle(raw: string): string {
  return (raw ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/【[^】]*】/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\([^)]*\)|（[^）]*）/g, '')
    .replace(/(高清|无损|完整版|官方版?|MV|mv|4K|Hi-Res|纯音乐|伴奏|字幕|歌词|翻唱|cover)/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 非原唱标记：翻唱 / Live / DJ / 伴奏 / 片段等二次创作版本。
 * 用户要求「一定要选原唱（或者播放量高的）」，这些版本一律降权。
 */
const NON_ORIGINAL_RE =
  /(翻唱|翻自|cover|dj|remix|混音|live|现场|演唱会|伴奏|纯音乐|试听|片段|节选|加速|降调|倍速|女生版|男生版|女声|男声|童声|饭制|串烧|钢琴|演奏|原唱[:：]|八音盒|小提琴|二胡|口琴|萨克斯|清唱|哼唱|吉他版|古筝|粤语版|日语版|英文版|慢摇|8d|3d|环绕|ktv|demo|改编|修复|铃声|截取|广场舞)/i

/**
 * 括号内的画质 / 音质 / 常规标签，不算「二创版本」标记，放行自动匹配。
 * 例如【4K Hi-Res】【无损】【官方MV】【P1】都是 B 站标题常见噪声。
 */
const SAFE_BRACKET_RE =
  /^(?:4k|8k|hi-?res|hires|hifi|无损|全景声|杜比|1080p|60帧|蓝光|黑胶|flac|官方|完整|超清|高清|mv|动态歌词|滚动歌词|字幕|p\d+|高音质|立体声|环绕声|立体|收藏)/i

/** 括号里的二创 / 版本标记（在 NON_ORIGINAL_RE 基础上补 R&B / Version 等英文写法） */
const VERSION_TAG_RE = new RegExp(
  `${NON_ORIGINAL_RE.source}|r&b|rhythm|version|inst(?:rumental)?|off ?vocal|karaoke|acoustic|unplugged|cover版|纯伴奏`,
  'i',
)

/**
 * 判断 B 站标题里是否带明显的「非原唱 / 特定版本」标记。
 * 只看括号 / 方括号 / 书名号标签；画质音质标签放行。
 * 命中时自动匹配直接放弃，避免「倒带 (R&B)」「夜曲 (DJ版)」被硬套成原曲歌词。
 * 用户仍可通过歌词页「信息确认」手动指定，不受此限制。
 */
function hasVersionMarker(rawTitle: string): boolean {
  const brackets = String(rawTitle ?? '').match(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g) ?? []
  return brackets.some((b) => {
    const inner = b.slice(1, -1).trim()
    if (!inner || SAFE_BRACKET_RE.test(inner)) return false
    return VERSION_TAG_RE.test(inner)
  })
}

/**
 * 判断候选是否疑似原唱；无信号时保守视为原唱。
 *
 * 注意：QQ 音乐的 singer.type 不是「是否原唱」标识。
 * 实测：张芸京《偏爱》type=1 是原唱，Ghost 王琳凯翻唱版 type=0；
 * 周杰伦《夜曲》type=0，合唱者潘儿 type=1。两者没有对应关系，故不再使用。
 */
function judgeOriginal(parts: {
  title: string
  subtitle?: string
  album?: string
}): boolean {
  const text = `${parts.title} ${parts.subtitle ?? ''} ${parts.album ?? ''}`
  // 只靠歌名/副标题/专辑名里的二创关键词排除翻唱版本
  if (NON_ORIGINAL_RE.test(text)) return false
  return true
}


/** 源优先级：QQ 音乐 > 网易云 > 酷狗（用户要求优先 QQ 音乐） */
const SOURCE_PRIORITY: Record<MetaCandidate['source'], number> = {
  qq: 0,
  netease: 1,
  kugou: 2,
}

/** 候选排序：原唱优先 → QQ 音乐优先 → 曲库热度（结果序号）优先 → 标题相似度 */
function rankCandidates(a: MetaCandidate, b: MetaCandidate, target: string, artist: string): number {
  const ao = a.original === false ? 1 : 0
  const bo = b.original === false ? 1 : 0
  if (ao !== bo) return ao - bo
  if (SOURCE_PRIORITY[a.source] !== SOURCE_PRIORITY[b.source]) {
    return SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source]
  }
  const ar = a.rank ?? 99
  const br = b.rank ?? 99
  if (ar !== br) return ar - br
  return titleSimilarity(b, target, artist) - titleSimilarity(a, target, artist)
}

/** 标题 / 歌手相关度打分，用于剔除「夜曲」搜出「发如雪」这类噪声 */
function titleSimilarity(c: MetaCandidate, target: string, artist: string): number {
  const t = cleanTrackTitle(c.title).toLowerCase()
  const q = cleanTrackTitle(target).toLowerCase()
  let s = 0
  if (t === q) s += 70
  else if (t.includes(q) || q.includes(t)) s += 35
  else return 0
  if (artist && c.artist.toLowerCase().includes(artist.toLowerCase())) s += 20
  if (c.songId) s += 5
  return s
}

/** QQ 音乐曲库搜索（优先源，同曲取最早发行版本） */
async function searchQqMeta(keyword: string): Promise<MetaCandidate[]> {
  const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?new_json=1&format=json&p=1&n=10&w=${encodeURIComponent(keyword)}&t=0&cr=1&aggr=1&catZhida=1&platform=yqq.json&needNewCode=0`
  const res = await httpFetch(url, { headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' } })
  if (!res.ok) throw new LyricsError(`QQ 音乐搜索失败: ${res.status}`)
  const data = (await res.json()) as any
  const raw: any[] = data?.data?.song?.list ?? []

  // 同一 ksong.id 是同一首歌的不同专辑/录音版本。
  // 《偏爱》实测前 6 条里有 4 条是张芸京的不同专辑，会挤掉真正的翻唱候选；
  // 按发行时间取最早的一条，原唱自然排到最前。
  const groups = new Map<string, any[]>()
  for (const s of raw) {
    const key = String(s.ksong?.id ?? s.mid ?? s.id)
    const g = groups.get(key) ?? []
    g.push(s)
    groups.set(key, g)
  }
  const list = [...groups.values()].map((g) =>
      [...g].sort((a, b) => {
        const ta = a.time_public || '9999-12-31'
        const tb = b.time_public || '9999-12-31'
        return ta.localeCompare(tb) || (a.index_album ?? 99) - (b.index_album ?? 99)
      })[0],
  )

  return list
      .map((s, i) => {
        const title = String(s.name ?? '')
        const subtitle = String(s.subtitle ?? '')
        const album = String(s.album?.name ?? '')
        return {
          title,
          artist: (s.singer ?? []).map((x: any) => x.name).join('/'),
          cover: s.album?.mid
              ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${s.album.mid}.jpg`
              : undefined,
          source: 'qq' as const,
          songId: String(s.mid ?? ''),
          rank: i,
          // QQ 音乐 interval 单位为秒，供 S_duration 使用
          duration: Number(s.interval) > 0 ? Math.round(Number(s.interval)) : undefined,
          album,
          subtitle,
          original: judgeOriginal({ title, subtitle, album }),
        } satisfies MetaCandidate
      })
      .filter((s: MetaCandidate) => s.title)
}


/** 酷狗曲库搜索 */
async function searchKugouMeta(keyword: string): Promise<MetaCandidate[]> {
  const url = `https://songsearch.kugou.com/song_search_v2?keyword=${encodeURIComponent(keyword)}&page=1&pagesize=10`
  const res = await httpFetch(url, { headers: { 'User-Agent': UA, Referer: 'https://www.kugou.com/' } })
  if (!res.ok) throw new LyricsError(`酷狗搜索失败: ${res.status}`)
  const data = (await res.json()) as any
  const list: any[] = data?.data?.lists ?? []
  return list
    .map((s, i) => {
      const rawName = String(s.SongName ?? s.FileName ?? '')
      const rawFile = String(s.FileName ?? '')
      const album = String(s.AlbumName ?? '')
      return {
        title: cleanTrackTitle(rawName),
        artist: cleanTrackTitle(String(s.SingerName ?? '')),
        source: 'kugou' as const,
        songId: String(s.FileHash ?? s.ID ?? ''),
        rank: i,
        // 酷狗 Duration 单位为秒
        duration: Number(s.Duration) > 0 ? Math.round(Number(s.Duration)) : undefined,
        album,
        original: judgeOriginal({ title: rawName, subtitle: rawFile, album }),
      } satisfies MetaCandidate
    })
    .filter((s: MetaCandidate) => s.title)
}

/** 曲库搜索结果缓存：keyword -> 结果 + 时间戳；TTL 由设置项 searchCacheHours 控制（0=不缓存） */
const metaSearchCache = new Map<string, { at: number; data: MetaCandidate[] }>()

/** 设置页「清除匹配缓存」 */
export function clearMatchCache(): number {
  const size = metaSearchCache.size
  metaSearchCache.clear()
  coverFallbackCache.clear()
  return size
}
/** 当前匹配结果缓存的条目数，供 UI 展示 / 排障 */
export function getMatchCacheSize(): number {
  return metaSearchCache.size
}

/** 三源并行搜索曲库元数据；按设置里的「优先平台」顺序决定同名去重保留哪个来源 */
export async function searchTrackMeta(keyword: string): Promise<MetaCandidate[]> {
  const key = keyword.trim()
  if (!key) return []
  const settings = settingsFileStore.getSettings()
  const ttl = Math.max(0, Number(settings.searchCacheHours ?? 24)) * 3600_000
  if (ttl > 0) {
    const hit = metaSearchCache.get(key)
    if (hit && Date.now() - hit.at < ttl) return hit.data
    if (hit) metaSearchCache.delete(key)
  }

  const byPlatform: Record<string, () => Promise<MetaCandidate[]>> = {
    qq: () => searchQqMeta(key),
    netease: () => searchNetease(key).then((songs) =>
      songs.map((s, i) => ({
        title: String(s.name ?? ''),
        artist: (s.artists ?? []).map((a) => a.name).join('/'),
        source: 'netease' as const,
        songId: String(s.id),
        rank: i,
        // 网易云 duration / dt 单位为毫秒
        duration: Number(s.duration ?? s.dt) > 0
          ? Math.round(Number(s.duration ?? s.dt) / 1000)
          : undefined,
        album: s.album?.name,
        original: judgeOriginal({
          title: String(s.name ?? ''),
          subtitle: (s.alias ?? []).join(' '),
          album: s.album?.name,
        }),
      })),
    ),
    kugou: () => searchKugouMeta(key),
  }
  const order = Array.isArray(settings.lyricsSourcePriority) && settings.lyricsSourcePriority.length
    ? settings.lyricsSourcePriority
    : ['qq', 'netease', 'kugou']
  // 优先平台排前面；末尾补齐剩余平台，保证三个来源都会查
  const platforms = [...new Set([...order, 'netease', 'qq', 'kugou'])]
    .filter((p) => p in byPlatform)
  const settled = await Promise.allSettled(platforms.map((p) => byPlatform[p]()))
  const merged: MetaCandidate[] = []
  // 先出现的来源优先保留，避免多平台都有结果时优先级不明确；
  // 但同名同歌手的后续平台结果要用来补齐封面 / 时长（网易云与酷狗搜索不返回封面）
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue
    for (const c of r.value) {
      if (!c.title) continue
      const dedupe = `${c.title.toLowerCase()}|${c.artist.toLowerCase()}`
      const idx = merged.findIndex((m) =>
        `${m.title.toLowerCase()}|${m.artist.toLowerCase()}` === dedupe)
      if (idx >= 0) {
        const cur = merged[idx]
        if ((!cur.cover && c.cover) || (!cur.duration && c.duration)) {
          merged[idx] = {
            ...cur,
            cover: cur.cover || c.cover,
            duration: cur.duration || c.duration,
          }
        }
        continue
      }
      merged.push(c)
    }
  }
  merged.sort((a, b) => rankCandidates(a, b, key, ''))
  const result = merged.slice(0, 30)
  if (ttl > 0) metaSearchCache.set(key, { at: Date.now(), data: result })
  return result
}

/**
 * 按标题自动匹配标准歌名与歌手。
 *
 * 修复「瞎匹配」：
 * 1. 只用清洗后的歌名检索，绝不把 B 站 UP 主名 / 作者拼进搜索词；
 * 2. 只接受「歌名精确相等」或「歌手也命中」的候选，模糊包含关系一律丢弃；
 * 3. 若没有任何高置信候选则返回 null，让上层回退到原始标题 + 字幕歌词，而不是硬套一首歌。
 */
/**
 * 按标题匹配标准歌名与歌手。
 *
 * trustedArtist = true 表示调用方传入的 artist 是用户手动确认过的可信歌手
 * （信息确认面板 / 本地记忆），此时放宽版本标记限制，并把它作为歌手提示。
 * 自动匹配时 artist 常是 B 站 UP 主名，一律忽略。
 */
/**
 * 曲库文字反向校正（听歌识曲的零成本替代）：
 * 标题噪声清洗后仍匹配不上时，按常见分隔符把标题切成片段，逐个交给三源曲库判定，
 * 取第一个「歌名精确相等」的候选。这样即使标题残留未知噪声（如 "4K有字-muxed"），
 * 曲库里的标准歌名也能反向把它纠正过来。
 *
 * 安全约束：片段长度 2–20、必须含中文或字母（纯数字丢弃）、最多试 6 片、
 * 只接受歌名精确相等，杜绝「夜曲」匹配到「夜曲串烧版」这类瞎匹配。
 */
async function reverseCorrectByLibrary(title: string): Promise<MetaCandidate | null> {
  const raw = String(title ?? '').replace(/<[^>]+>/g, '')
  const pieces = [
    ...new Set(
      raw
        .split(/[·•・\-–—_|｜~～\s【】\[\]()（）《》]+/)
        .map((x) => cleanTrackTitle(x))
        .filter((x) => x.length >= 2 && x.length <= 20 && /[\u4e00-\u9fa5a-zA-Z]/.test(x)),
    ),
  ].sort((a, b) => b.length - a.length)

  for (const piece of pieces.slice(0, 6)) {
    try {
      const cands = await searchTrackMeta(piece)
      const norm = (s: string) => cleanTrackTitle(s).toLowerCase().replace(/[\s·・]/g, '')
      const target = norm(piece)
      const exact = cands.filter((c) => norm(c.title) === target)
      if (!exact.length) continue
      const originals = exact.filter((c) => c.original !== false)
      const pool = originals.length ? originals : exact
      return [...pool].sort((a, b) => rankCandidates(a, b, piece, ''))[0]
    } catch {
      // 单片失败不影响其他片
    }
  }
  return null
}

/** QQ 兜底封面缓存：批量导入同一首歌时不重复发请求 */
const coverFallbackCache = new Map<string, string | null>()

/**
 * 网易云 / 酷狗搜索结果不带封面；跨平台的同名同歌手结果也没命中时，
 * 用 QQ 音乐按「歌名 歌手」补一张，避免歌单一直显示 B 站封面。
 */
async function ensureCandidateCover(c: MetaCandidate): Promise<MetaCandidate> {
  if (c.cover) return c
  const key = `${c.title}|${c.artist ?? ''}`
  if (coverFallbackCache.has(key)) {
    const hit = coverFallbackCache.get(key)
    return hit ? { ...c, cover: hit } : c
  }
  try {
    const qq = await searchQqMeta(`${c.title} ${c.artist ?? ''}`.trim())
    const hit = qq.find((x) => x.cover && (
      cleanTrackTitle(x.title) === cleanTrackTitle(c.title) ||
      (x.artist && c.artist &&
        (x.artist.includes(c.artist) || c.artist.includes(x.artist)))
    )) ?? qq.find((x) => x.cover)
    coverFallbackCache.set(key, hit?.cover ?? null)
    if (hit?.cover) return { ...c, cover: hit.cover }
  } catch {
    // 补不到封面就留空，列表按既有兜底逻辑显示 B 站原封面
    coverFallbackCache.set(key, null)
  }
  return c
}

/**
 * 判断外部候选是否与 B 站原始信息完全相同。
 * 歌名 / 歌手 / 封面三项都一致时，这次「匹配」没有任何信息增量，
 * 不应写成 match_*，否则详情弹窗会把 B 站原始封面误标成平台匹配封面。
 */
export function isNoOpMatch(
  candidate: MetaCandidate,
  original: { title: string; artist: string; cover?: string },
): boolean {
  const norm = (s: string) => cleanTrackTitle(s).toLowerCase()
  return norm(candidate.title) === norm(original.title || '')
    && norm(candidate.artist || '') === norm(original.artist || '')
    && (candidate.cover || '') === (original.cover || '')
}

/** 匹配结果：采纳的 meta、分数信息、是否为 veto/低分候选等判定细节 */
export interface MatchOutcome {
  candidate: MetaCandidate | null
  score: MatchScoreInfo | null
  cleanInfo: ExtractResult
}

/**
 * 完整匹配结果：先用既有清洗 / 原唱 / 歌手规则圈定候选池，再对池内每个
 * 外部平台候选按 scoreMatch 打分（MIN(Clean_Cap, Base_Score + Rank_Bonus) + 一票否决），
 * 取最高分。trackDurationSec 必须是该分P的单曲时长，不能传合集总时长。
 */
export async function matchTrackMetaOutcome(
  title: string,
  _artist?: string,
  trustedArtist = false,
  trackDurationSec: number | null = null,
): Promise<MatchOutcome> {
  const cleanInfo = extractSongInfoDetailed(title)
  const parsed = { title: cleanInfo.title, artist: cleanInfo.artist }
  const cleaned = cleanTrackTitle(parsed.title || title)
  const none: MatchOutcome = { candidate: null, score: null, cleanInfo }
  if (!cleaned) return none
  // 自动匹配：合集 / 歌单类标题、带二创版本标记的标题不参与曲库匹配
  if (!trustedArtist && hasVersionMarker(title)) return none
  if (/合集|串烧|连唱|盘点|歌单|全收录|\d+\s*首|\d+\s*小时/i.test(title) || cleaned.length > 30) return none

  const scoreFor = (c: MetaCandidate): MatchScoreInfo => scoreMatch({
    cleanedTitle: cleanInfo.title || cleaned,
    cleanedArtist: cleanInfo.artist,
    cleanConfidence: cleanInfo.confidence,
    trackDurationSec,
    candidate: c,
  })
  const finish = async (c: MetaCandidate | null): Promise<MatchOutcome> => {
    if (!c) return none
    const withCover = await ensureCandidateCover(c)
    return { candidate: withCover, score: scoreFor(withCover), cleanInfo }
  }

  const candidates = await searchTrackMeta(cleaned)
  if (!candidates.length) {
    // 清洗后仍搜不到：让曲库用标题片段反向校正（零成本「文字识曲」）
    return finish(await reverseCorrectByLibrary(title))
  }
  const norm = (s: string) => cleanTrackTitle(s).toLowerCase().replace(/[\s·・]/g, '')
  const target = norm(cleaned)

  const exact = candidates.filter((c) => norm(c.title) === target)
  // 歌手提示：标题解析结果优先；仅当用户手动确认过时才采用传入的 artist，
  // 否则 B 站 UP 主名会把「XX - 夜曲」带偏，出现「人名匹配不上」。
  const hintArtist = parsed.artist || (trustedArtist ? _artist ?? '' : '')
  const artistMatched = candidates.filter(
    (c) =>
      norm(c.title) === target ||
      (hintArtist &&
        c.artist.toLowerCase().includes(hintArtist.toLowerCase()) &&
        (norm(c.title).includes(target) || target.includes(norm(c.title)))),
  )
  const relevant = exact.length ? exact : artistMatched
  if (!relevant.length) return finish(await reverseCorrectByLibrary(title))

  // 有可信歌手时优先保留歌手能对上的候选，避免同名翻唱版本
  const artistFiltered = hintArtist
    ? relevant.filter((c) => c.artist.toLowerCase().includes(hintArtist.toLowerCase()))
    : []
  const pool0 = artistFiltered.length ? artistFiltered : relevant
  const originals = pool0.filter((c) => c.original !== false)
  const pool = originals.length ? originals : pool0

  const ranked = [...pool].map((c) => ({ c, s: scoreFor(c) })).sort((a, b) => {
    // 一票否决 / 零分候选永远沉底：任何平台的劣质候选都不能上位
    if (!a.s.score !== !b.s.score) return a.s.score ? -1 : 1
    // 平台优先级：QQ 音乐 > 网易云 > 酷狗。分数差在 0.1 以内视为同档，同档内平台优先；
    // 差距明显时仍以分数为准，避免低分 QQ 候选盖过高分候选造成误匹配。
    if (Math.abs(a.s.score - b.s.score) <= 0.1) {
      const pa = SOURCE_PRIORITY[a.c.source] ?? 99
      const pb = SOURCE_PRIORITY[b.c.source] ?? 99
      if (pa !== pb) return pa - pb
    }
    if (b.s.score !== a.s.score) return b.s.score - a.s.score
    const wa = isWhitelistArtist(a.c.artist) ? 1 : 0
    const wb = isWhitelistArtist(b.c.artist) ? 1 : 0
    if (wa !== wb) return wb - wa
    return rankCandidates(a.c, b.c, cleaned, hintArtist)
  })
  if (!ranked.length) return none
  return finish(ranked[0].c)
}

/** QQ 音乐歌词（mid 直取）。接口现在多返回纯 JSON，少数情况仍是 JSONP，两种都兼容 */
async function getQqLyric(mid: string): Promise<LyricData | null> {
  if (!mid) return null
  const url = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(mid)}&g_tk=5381&format=json&nobase64=1`
  const res = await httpFetch(url, { headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' } })
  if (!res.ok) return null
  const raw = (await res.text()).trim()
  let data: any = null
  // 先按纯 JSON 解析；只有确实是 callback(...) 包裹时才剥壳（不能盲目剥，否则会截断歌词里的括号）
  try {
    data = JSON.parse(raw)
  } catch {
    if (/^[\w$.]+\(/.test(raw)) {
      try {
        data = JSON.parse(raw.replace(/^[\w$.]+\(/, '').replace(/\)\s*;?$/, ''))
      } catch {
        return null
      }
    } else {
      return null
    }
  }
  const main = parseLrc(String(data?.lyric ?? ''))
  if (!main.length) return null
  return {
    lines: mergeLyrics(main, parseLrc(String(data?.trans ?? '')), new Map(), []),
    source: 'qq',
    offset: 0,
  }
}

/** 按曲库候选直接取歌词；酷狗无稳定公开歌词接口，回退网易云按歌名搜索 */
export async function getLyricsByCandidate(c: MetaCandidate): Promise<LyricData | null> {
  try {
    if (c.source === 'netease' && c.songId) return await getLyricById(Number(c.songId))
    if (c.source === 'qq') return await getQqLyric(c.songId)
    if (c.source === 'kugou' && c.title) {
      // 酷狗只有 id 没有歌词接口：用候选歌名去网易云搜同曲，
      // 仅接受歌名规范化后相等的结果，避免把别的歌的歌词串进来
      const songs = await searchNetease(`${c.title}${c.artist ? ` ${c.artist}` : ''}`.trim())
      const target = normTitle(c.title)
      const exact = songs.find((s) => normTitle(s.name) === target)
      if (exact?.id != null) return await getLyricById(exact.id)
    }
    return null
  } catch {
    return null
  }
}

/** 歌名归一化，用于「精确相等」判定 */
function normTitle(s: string): string {
  return cleanTrackTitle(s).toLowerCase().replace(/[\s·・'’]/g, '')
}

/* ==================== music-menu 白名单表 ==================== */
/**
 * 逻辑：先把「歌曲名 + 歌手」拿到 music-menu 表里查，命中才做曲库匹配与歌词查找；
 * 没命中就直接放弃，避免 B 站标题瞎匹配。
 * 表格式：UTF-8 CSV / TXT，两列（歌名, 歌手），支持中文/英文表头。
 * 查找位置：项目根、exe 同目录、data/、缓存目录下的
 * music-menu.csv（也可放 music-menu.txt）；推荐放 data/，清缓存不会丢表。
 * 表文件不存在时不启用闸门（保持原行为）；表存在但为空则一律不匹配。
 */
interface MenuItem { title: string; artist: string }
let musicMenuCache: MenuItem[] | null = null
let musicMenuLoaded = false
let musicMenuFileFound = false

/** 候选歌单文件（music-menu.csv/.txt）的搜索路径，覆盖开发态、打包态与数据目录 */
function musicMenuPaths(): string[] {
  const roots = [
    app.getAppPath(), process.cwd(), dirname(app.getPath('exe')),
    getAppDataDir(),
    app.getPath('userData'),
  ]
  const out: string[] = []
  for (const r of roots) {
    if (!r) continue
    out.push(join(r, 'music-menu.csv'), join(r, 'music-menu.txt'))
  }
  return [...new Set(out)]
}

/** 拆分歌单一行：支持制表符 / 逗号 / 竖线分隔，去 BOM 与引号 */
function splitMenuCells(line: string): string[] {
  return line
    .split(/\t|,|\|/)
    .map((s) => s.trim().replace(/^\uFEFF/, '').replace(/^"|"$/g, ''))
}

/** 歌手名归一化：去空白 / 中点 / 引号 / 括号并转小写，用于菜单匹配 */
function normArtist(s: string): string {
  return (s ?? '').trim().toLowerCase().replace(/[\s·・'’（）()]/g, '')
}

/** 解析歌单二维数组：自动识别表头（歌名 / 歌手列），无表头时默认第 0/1 列，归一化后过滤空标题 */
function parseMenuRows(rows: string[][]): MenuItem[] {
  if (!rows.length) return []
  const head = rows[0].map((s) => s.toLowerCase())
  const ti = head.findIndex((s) => /^(歌名|歌曲名|歌曲|title|song|name|track)$/.test(s))
  const ai = head.findIndex((s) => /^(歌手|歌手名|演唱|artist|singer|author)$/.test(s))
  const hasHead = ti >= 0 || ai >= 0
  const body = hasHead ? rows.slice(1) : rows
  const tcol = ti >= 0 ? ti : 0
  const acol = ai >= 0 ? ai : 1
  return body
    .map((r) => ({ title: r[tcol] ?? '', artist: r[acol] ?? '' }))
    .filter((x) => x.title)
    .map((x) => ({ title: normTitle(x.title), artist: normArtist(x.artist) }))
}

/** 懒加载本地歌单（首次读盘后缓存），任何路径都不存在时返回空列表，不影响启动 */
function loadMusicMenu(): MenuItem[] {
  if (musicMenuLoaded) return musicMenuCache ?? []
  musicMenuLoaded = true
  for (const p of musicMenuPaths()) {
    if (!existsSync(p)) continue
    musicMenuFileFound = true
    try {
      const text = readFileSync(p, 'utf8')
      const rows = text.split(/\r?\n/).filter((l) => l.trim()).map(splitMenuCells)
      musicMenuCache = parseMenuRows(rows)
    } catch (e) {
      console.warn('[music-menu] 读取失败:', p, e)
      musicMenuCache = []
    }
    return musicMenuCache ?? []
  }
  musicMenuCache = []
  return []
}

/** 歌名 + 歌手是否命中白名单；歌手为空时只按歌名匹配 */
function inMusicMenu(title: string, artist: string): boolean {
  const menu = loadMusicMenu()
  if (!musicMenuFileFound) return true // 没有表文件：不启用闸门
  if (!menu.length) return false
  const t = normTitle(title)
  const a = normArtist(artist)
  return menu.some(
    (m) => m.title === t && (!a || !m.artist || m.artist === a || m.artist.includes(a) || a.includes(m.artist)),
  )
}

/**
 * 根据标题自动匹配歌词。
 *
 * 严格模式（默认）：只有曲库里存在歌名精确相等的候选才取词，否则直接抛错，
 * 由渲染层回退到「原始标题 + 空歌手 + B 站字幕 / 空歌词」，杜绝瞎匹配。
 * lockMeta = true（用户已在信息确认面板手动指定歌名歌手）时按用户给的信息检索，
 * 但同样要求歌名精确相等，不再取搜索结果第一条。
 */
export async function matchLyrics(title: string, artist: string, lockMeta = false): Promise<LyricData> {
  const parsed = extractSongInfoDetailed(title)
  const queryTitle = lockMeta ? cleanTrackTitle(title) : cleanTrackTitle(parsed.title || title)
  if (!queryTitle) throw new LyricsError('未找到匹配的歌词')
  // 清洗不出来（confidence=none）或仅靠噪声得到候选（low）：不更改 match_title / match_artist
  if (!lockMeta && (parsed.confidence === 'none' || parsed.confidence === 'low')) {
    throw new LyricsError('未找到匹配的歌词')
  }

  // 合集 / 串烧 / 超长标题 / 带二创版本标记的标题一律不做自动曲库匹配
  // （手动锁定时尊重用户选择，不受此限制）
  if (
    !lockMeta &&
    (hasVersionMarker(title) ||
      /合集|串烧|连唱|盘点|歌单|全收录|带滚动歌词|\d+\s*首|\d+\s*小时/i.test(title) ||
      queryTitle.length > 30)
  ) {
    throw new LyricsError('未找到匹配的歌词')
  }

  // music-menu 白名单闸门：表内没有的「歌名 + 歌手」不做曲库匹配、不找歌词
  // 手动锁定时尊重用户选择，不受白名单限制
  if (!lockMeta && !inMusicMenu(queryTitle, parsed.artist || artist)) {
    throw new LyricsError('未找到匹配的歌词')
  }

  // 手动锁定时也走三源曲库精确匹配（用户填的歌手此时可信），
  // 之前这里直接置 null、只靠网易云模糊兜底，导致「夜曲 / 周杰伦」反而取不到歌词。
  const meta = (await matchTrackMetaOutcome(title, artist, lockMeta, null)).candidate
  if (meta) {
    const direct = await getLyricsByCandidate(meta)
    if (direct) return { ...direct, title: meta.title, artist: meta.artist, cover: meta.cover }
  }

  // 网易云兜底：只用清洗后的歌名检索，且只接受歌名精确相等的歌曲
  // 歌手提示优先用标题解析结果；B 站传入的 artist 常是 UP 主名，不可信，不参与排序
  const hintArtist = parsed.artist || (lockMeta ? artist : '')
  const keyword = lockMeta ? `${queryTitle} ${artist}`.trim() : queryTitle
  const target = normTitle(queryTitle)
  let songs: NeteaseSong[]
  try {
    songs = await searchNetease(keyword)
  } catch {
    songs = []
  }
  let exact = songs.filter((s) => normTitle(s.name) === target)
  // 手动锁定时，关键词里拼了歌手可能搜不到，再用纯歌名重试一次
  if (!exact.length && lockMeta && keyword !== queryTitle) {
    try {
      songs = await searchNetease(queryTitle)
      exact = songs.filter((s) => normTitle(s.name) === target)
    } catch {
      // 保持空结果
    }
  }
  if (!exact.length) throw new LyricsError('未找到匹配的歌词')

  const artistOf = (s: NeteaseSong) => (s.artists ?? []).map((a) => a.name).join('/')
  if (hintArtist) {
    // 有可信歌手提示（标题解析 / 用户手填）时，优先只保留歌手能对上的版本
    const h = hintArtist.toLowerCase()
    const matchedArtist = exact.filter((s) => {
      const a = artistOf(s).toLowerCase()
      return a.includes(h) || h.includes(a)
    })
    if (matchedArtist.length) exact = matchedArtist
    else if (!lockMeta) throw new LyricsError('未找到匹配的歌词')
    // 手动锁定且曲库没有该歌手版本时，保留同名候选按原唱排序取词（用户已确认歌名）
  } else if (!lockMeta && new Set(exact.map(artistOf)).size > 1) {
    // 同名歌曲存在多个不同歌手（原唱 + 翻唱），自动模式无法确定是哪一首。
    // 之前按搜索顺序取第一首，会把「夜曲」显示成「阿杰」这类错误人名；
    // 现在宁缺勿滥，回退 B 站原始信息，由用户点歌词页「信息确认」手动指定。
    throw new LyricsError('未找到匹配的歌词')
  }

  exact.sort((a, b) => {
    const oa = judgeOriginal({ title: a.name, subtitle: (a.alias ?? []).join(' '), album: a.album?.name }) ? 1 : 0
    const ob = judgeOriginal({ title: b.name, subtitle: (b.alias ?? []).join(' '), album: b.album?.name }) ? 1 : 0
    return ob - oa
  })

  let detail: Awaited<ReturnType<typeof getNeteaseLyric>> | null = null
  let matched: NeteaseSong | null = null
  for (const song of exact.slice(0, 5)) {
    try {
      detail = await getNeteaseLyric(song.id)
      if (detail.lrc) {
        matched = song
        break
      }
    } catch {
      // 尝试下一首
    }
  }
  if (!detail || !detail.lrc || !matched) throw new LyricsError('该歌曲暂无歌词')

  const main = parseLrc(detail.lrc)
  if (!main.length) throw new LyricsError('该歌曲暂无歌词')
  const lines = mergeLyrics(main, parseLrc(detail.tlyric), parseQrc(detail.klyric), parseLrc(detail.romaji))

  return {
    lines,
    source: 'netease',
    title: lockMeta ? undefined : matched.name,
    artist: lockMeta ? undefined : matched.artists?.map((a) => a.name).join('/'),
    offset: 0,
  }
}

/** 主动搜索歌词（供手动选择） */
export async function searchLyrics(keyword: string): Promise<{ id: number; title: string; artist: string }[]> {
  const songs = await searchNetease(keyword)
  return songs.map((s) => ({
    id: s.id,
    title: s.name,
    artist: s.artists?.map((a) => a.name).join('/') ?? '',
  }))
}

/** 按网易云歌曲 id 获取歌词 */
export async function getLyricById(id: number): Promise<LyricData> {
  const detail = await getNeteaseLyric(id)
  const main = parseLrc(detail.lrc)
  if (!main.length) throw new LyricsError('该歌曲暂无歌词')
  const qrc = parseQrc(detail.klyric)
  return {
    lines: mergeLyrics(main, parseLrc(detail.tlyric), qrc, parseLrc(detail.romaji)),
    source: 'netease',
    offset: 0,
  }
}

