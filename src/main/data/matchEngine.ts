/**
 * 标题清洗 / 歌曲名提取：严格按「先《》→再【】→噪声→连字符→白名单→平台搜索→无结果不改」执行。
 * 置信度只在这里计算，是否写入 match_* 由调用方按规则决定。
 *
 * @file matchEngine.ts
 * @description 从 B 站标题中按优先级规则清洗噪声并提取歌曲名/歌手，计算清洗置信度；含非歌曲视频标题否决，避免教学/口播/资讯类标题被当成高置信度歌名
 * @dependencies ./matchConfig
 * @usedBy ipc.ts、bilibili/lyrics.ts、data/matchScoring.ts（Confidence 类型）
 * @note 第 6 步平台搜索采纳由 lyrics.ts / ipc.ts 完成；清洗不出来、仅剩噪声或判定为非歌曲视频标题时返回 confidence=none，调用方不写 match_*
 */
import {
  getNoiseWords, getPriorityRule, getWhitelistArtists, isWhitelistArtist,
} from './matchConfig'

export type Confidence = 'high' | 'medium-high' | 'medium' | 'low' | 'none'

export interface ExtractResult {
  title: string
  artist: string
  confidence: Confidence
  source: 'book_title' | 'dash' | 'noise' | 'none'
}

/** 转义字符串中的正则元字符，供噪声词 / 规则 pattern 安全地拼进 RegExp */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 第 3 步：按 noise.json 移除噪声词，并清理多余空格 / 分隔符 / 括号残留 */
export function cleanNoise(text: string): string {
  let s = (text ?? '').replace(/<[^>]+>/g, '')
  const words = getNoiseWords().slice().sort((a, b) => b.length - a.length)
  for (const w of words) {
    if (!w) continue
    try {
      s = s.replace(new RegExp(escapeRe(w), 'gi'), ' ')
    } catch {
      // 非法正则配置的噪声词直接跳过
    }
  }
  return s
    .replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, ' ')
    .replace(/[|｜_～~·•]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(?:^\s*[-–—]\s*|\s*[-–—]\s*$)/g, '')
    .trim()
}

/** 第 5 步：在标题里查找白名单歌手；命中即作为歌手候选 */
export function findWhitelistArtist(text: string): string {
  const raw = (text ?? '').trim()
  if (!raw) return ''
  const hit = getWhitelistArtists()
    .slice()
    .sort((a, b) => b.length - a.length)
    .find((a) => raw.toLowerCase().includes(a.trim().toLowerCase()))
  return hit?.trim() ?? ''
}

/** 第 1 步：全局提取《》内容，多个取第一个非空 */
function extractBookTitle(raw: string): string {
  const rule = getPriorityRule('book_title')
  const source = rule?.pattern || '《([^》]+)》'
  let re: RegExp
  try {
    re = new RegExp(source, 'g')
  } catch {
    re = /《([^》]+)》/g
  }
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) {
    const candidate = (m[1] ?? '').trim()
    if (candidate) return candidate
  }
  return ''
}

/** 第 2 步：【】内的白名单歌手先提取，再整体清洗掉；若内含《》已在第 1 步提取 */
function extractBracketArtist(raw: string): string {
  const rule = getPriorityRule('bracket')
  let re: RegExp
  try {
    re = new RegExp(rule?.pattern || '【[^】]*】', 'g')
  } catch {
    re = /【[^】]*】/g
  }
  const blocks = raw.match(re) ?? []
  for (const block of blocks) {
    const hit = findWhitelistArtist(block)
    if (hit) return hit
  }
  return ''
}

/** 第 4 步：连字符前后拆分，白名单侧判为歌手 */
function splitByDash(text: string): { title: string; artist: string; confidence: Confidence } {
  const rule = getPriorityRule('dash')
  let re: RegExp
  try {
    re = new RegExp(rule?.pattern || '(.+?)\\s[-–—]\\s(.+)')
  } catch {
    re = /(.+?)\s[-–—]\s(.+)/
  }
  const m = text.match(re)
  if (!m) return { title: '', artist: '', confidence: 'none' }
  const a = (m[1] ?? '').trim()
  const b = (m[2] ?? '').trim()
  if (!a || !b) return { title: '', artist: '', confidence: 'none' }
  if (isWhitelistArtist(a)) return { title: b, artist: a, confidence: 'high' }
  if (isWhitelistArtist(b)) return { title: a, artist: b, confidence: 'high' }
  // 两侧都不是白名单：默认前为歌曲名、后为歌手名
  return { title: a, artist: b, confidence: 'medium' }
}

/**
 * 非歌曲视频标题判定：命中即视为口播 / 教学 / 资讯 / 鸡汤句，返回 confidence=none。
 * 只在 source==='noise'（标题靠清洗噪声得到、无《》/连字符结构）时调用。
 *
 * 短歌名保护：像「稻香」「海阔天空」这类短歌名没有可判定的文本特征，靠"短且无结构标记"
 * 放行，不做武断降级；它们是否与歌曲同名由后续曲库搜索验证（搜不到就不写 match_*）。
 */
function looksLikeNonSongTitle(text: string): boolean {
  const s = String(text ?? '').trim()
  if (!s) return false
  const length = Array.from(s).length

  // 1) 期数 / 集数 / 篇章：第X期、第X集、X期：、上中下期
  if (/第?\s*[0-9一二三四五六七八九十百]+\s*[期集讲节篇]/.test(s)) return true
  if (/(上|中|下)期/.test(s)) return true

  // 2) 视频栏目语义词：教学 / 解说 / 资讯 / 报告 / 评测等，歌名几乎不会撞这些词
  if (/教学|教程|入门|零基础|从零起步|包教包会|课程|课堂|讲座|公开课|讲解|解说|精讲|详解|精读|逐段|复盘|盘点|揭秘|真相|纪实|纪录片|记录片|实录|自录|现场|直击|专访|采访|访谈|考察|调查|年度报告|时光机|报告|论文|干货|攻略|指南|测评|评测|开箱|vlog|Vlog|视频|学习方法/.test(s)) return true

  // 3) 句子标点：逗号 / 句号 / 问号 / 叹号 / 分号 / 省略号 —— 口播句和鸡汤句的典型特征
  if (/[，,。！!？?；;…]/.test(s) || /\.{3,}/.test(s)) return true

  // 4) 分段分隔符：丨 ｜ ||
  if (/[丨｜]/.test(s) || /\|\|/.test(s)) return true

  // 5) 句末口播语气词 / 结构助词：…吧 / …啊 / …呢 / …的（长短语）
  if (length >= 7 && /[吧啊呀呢嘛哦的]$/.test(s)) return true

  // 6) 兜底：原口播句规则（长句 + 断句）
  const clauseCount = (s.match(/[，,。！？!?；;]/g) ?? []).length
  if (length >= 12 && clauseCount >= 2) return true
  if (length >= 24 && clauseCount >= 1) return true

  return false
}

/**
 * 完整七步流程。
 * 第 6 步（用歌曲名去平台搜索、候选歌手命中白名单则直接采纳）在 matchLyrics 里做，
 * 这里只提供 isWhitelistArtist / adoptCandidate 供其调用。
 */
export function extractSongInfoDetailed(rawTitle: string): ExtractResult {
  const raw = (rawTitle ?? '').replace(/<[^>]+>/g, '').trim()
  if (!raw) return { title: '', artist: '', confidence: 'none', source: 'none' }

  // 1. 《》优先
  let title = extractBookTitle(raw).trim()
  let artist = ''
  let confidence: Confidence = title ? 'medium-high' : 'none'
  let source: ExtractResult['source'] = title ? 'book_title' : 'none'

  // 2. 【】内的白名单歌手；《》已提取，【】整体后面会被清掉
  if (!artist) artist = extractBracketArtist(raw)

  // 3. 噪声清洗（对余下部分，不破坏已提取的《》歌名）
  const cleaned = cleanNoise(raw)
  if (!title) {
    // 4. 连字符拆分
    const split = splitByDash(cleaned)
    if (split.title) {
      title = split.title
      artist = artist || split.artist
      confidence = split.confidence
      source = 'dash'
    } else if (cleaned) {
      // 仅靠清洗噪声得到候选。若原标题本身已经是干净歌名（cleanNoise 没有剥离任何内容），
      // 这不属于「垃圾进」，给 medium（Clean_Cap 0.85）；否则才判 low（0.65）。
      // 否则「曾经的你」这类最常见的纯歌名标题会被永久压在 0.65、卡在默认 0.5 丢弃线下，
      // 即使曲库搜出了完全同名同歌手的结果也无法自动采纳。
      const untouched = cleaned === raw.trim()
      title = cleaned
      confidence = untouched ? 'medium' : 'low'
      source = 'noise'
    }
  }

  // 5. 白名单歌手辅助判断：命中则提高置信度并写 match_artist
  if (title && !artist) {
    const hit = findWhitelistArtist(raw) || findWhitelistArtist(cleaned)
    if (hit) {
      artist = hit
      if (confidence !== 'high') confidence = 'high'
    }
  }
  if (title && artist && confidence !== 'high' && isWhitelistArtist(artist)) {
    confidence = 'high'
  }

  // 7. 清洗不出来 / 只剩噪声 / 判定为非歌曲视频标题：不更改 match_title、match_artist
  if (!title || (source === 'noise' && looksLikeNonSongTitle(title)) || !cleanNoise(title)) {
    return { title: '', artist: '', confidence: 'none', source: 'none' }
  }
  return { title, artist, confidence, source }
}

/** 第 6 步：候选歌手命中白名单时直接采纳，置信度升为 high */
export function adoptCandidate(
  result: ExtractResult,
  candidateTitle: string,
  candidateArtist: string,
): ExtractResult {
  const title = candidateTitle || result.title
  if (!title) return result
  if (isWhitelistArtist(candidateArtist)) {
    return { title, artist: candidateArtist, confidence: 'high', source: result.source }
  }
  return { ...result, title }
}
