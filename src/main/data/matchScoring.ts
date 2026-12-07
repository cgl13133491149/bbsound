/**
 * 匹配置信度打分引擎（纯函数，不依赖 Electron / 网络 / 数据库）
 *
 * 匹配的参照物是 QQ 音乐 / 网易云 / 酷狗等「外部音乐平台的搜索结果」，
 * 不是与本地数据库比对。公式：
 *
 *   Match_Confidence = MIN(Clean_Cap, Base_Score + Rank_Bonus)
 *   Base_Score       = 0.5 × S_title + 0.3 × S_artist + 0.1 × S_duration
 *
 * 命中任一「一票否决」时结果直接为 0。
 * 默认判定线：>= 0.7 自动采纳；0.5 ~ 0.7 只作候选；< 0.5 丢弃。
 *
 * @file matchScoring.ts
 * @description 纯函数匹配置信度打分引擎，按标题/歌手/时长与排名计算分数并执行一票否决
 * @dependencies ../../bridge/types、./matchEngine（Confidence 类型）、./matchConfig
 * @usedBy ipc.ts、bilibili/lyrics.ts
 * @note 参照物是外部音乐平台搜索结果而非本地库；时长或歌手缺失时给中性 0.5 避免误杀；命中时长严重不符/歌手强冲突直接判 0
 */
import type { MatchScoreInfo, MetaCandidate } from '../../bridge/types'
import {
  DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
  DEFAULT_MATCH_PENDING_THRESHOLD,
} from '../../bridge/types'
import type { Confidence } from './matchEngine'
import { isWhitelistArtist } from './matchConfig'

/** 清洗质量上限：垃圾进垃圾出的防线 */
const CLEAN_CAP: Record<Confidence, number> = {
  high: 1.0,
  'medium-high': 0.95,
  medium: 0.85,
  low: 0.65,
  none: 0.0,
}

/** 把清洗置信度档位映射为分数上限：high=1 / medium-high=.95 / medium=.85 / low=.65 / none=0 */
export function cleanCapOf(confidence: Confidence): number {
  return CLEAN_CAP[confidence] ?? 0
}

/** 分数 → 中文档位，同时对应自动采纳 / 待确认 / 丢弃三条判定线 */
export function confidenceLabel(
  score: number,
  adopt = DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
  pending = DEFAULT_MATCH_PENDING_THRESHOLD,
): string {
  if (score >= adopt) return '高（自动采纳）'
  if (score >= pending) return '中（待确认）'
  if (score > 0) return '低（丢弃）'
  return '无'
}

/** 归一化：去版本括号、空白与常见标点，让「听海」与「听海 (Live版)」可比 */
function norm(raw: string): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, '')
    .replace(/[\s·・_\-—–.,，、!！?？'":：]/g, '')
    .trim()
}

/**
 * Jaro-Winkler 相似度（0~1）。
 * 按 Unicode 码点切分，中文标题不会出现按 UTF-16 单元比较导致的偏差。
 */
export function jaroWinkler(a: string, b: string): number {
  const s1 = Array.from(a)
  const s2 = Array.from(b)
  if (!s1.length || !s2.length) return 0
  if (a === b) return 1

  const window = Math.max(0, Math.floor(Math.max(s1.length, s2.length) / 2) - 1)
  const f1 = new Array<boolean>(s1.length).fill(false)
  const f2 = new Array<boolean>(s2.length).fill(false)
  let matches = 0
  for (let i = 0; i < s1.length; i++) {
    const start = Math.max(0, i - window)
    const end = Math.min(i + window + 1, s2.length)
    for (let j = start; j < end; j++) {
      if (f2[j] || s1[i] !== s2[j]) continue
      f1[i] = true
      f2[j] = true
      matches += 1
      break
    }
  }
  if (!matches) return 0

  let transpositions = 0
  let k = 0
  for (let i = 0; i < s1.length; i++) {
    if (!f1[i]) continue
    while (!f2[k]) k += 1
    if (s1[i] !== s2[k]) transpositions += 1
    k += 1
  }
  const jaro = (
    matches / s1.length +
    matches / s2.length +
    (matches - transpositions / 2) / matches
  ) / 3

  let prefix = 0
  for (let i = 0; i < Math.min(4, s1.length, s2.length); i++) {
    if (s1[i] !== s2[i]) break
    prefix += 1
  }
  return Math.min(1, jaro + prefix * 0.1 * (1 - jaro))
}

/** S_title：完全相等 1.0 / 包含 0.8 / Jaro-Winkler 0.5~0.8 / 毫无重合 0 */
function titleScore(cleanedTitle: string, candidateTitle: string): number {
  const a = norm(cleanedTitle)
  const b = norm(candidateTitle)
  if (!a || !b) return 0
  if (a === b) {
    // 归一化后相等、但原文带版本后缀（「听海」vs「听海 (Live版)」）属于包含关系，给 0.8
    return String(cleanedTitle).trim() === String(candidateTitle).trim() ? 1.0 : 0.8
  }
  if (a.includes(b) || b.includes(a)) return 0.8
  const jw = jaroWinkler(a, b)
  return jw < 0.5 ? 0 : Math.min(0.8, jw)
}

/** S_artist：相等或白名单 1.0 / 包含 0.8 / 未提取出歌手 0.5 中性 / 完全不同 0 */
function artistScore(cleanedArtist: string, candidateArtist: string): number {
  const a = norm(cleanedArtist)
  const b = norm(candidateArtist)
  if (!a) return 0.5
  // 候选没给歌手时无法判断，给中性分，避免所有结果被误杀
  if (!b) return 0.5
  if (a === b) return 1.0
  // 「匹配到白名单」：清洗出的是白名单歌手，且平台候选歌手包含该歌手
  if (isWhitelistArtist(cleanedArtist) && (b.includes(a) || a.includes(b))) return 1.0
  if (a.includes(b) || b.includes(a)) return 0.8
  return 0.0
}

export interface ScoreInput {
  /** 标题清洗出的歌曲名 */
  cleanedTitle: string
  /** 标题清洗出的歌手；为空表示未提取出歌手 */
  cleanedArtist: string
  cleanConfidence: Confidence
  /** B 站这一分P的单曲时长（秒）；合集总时长必须先按 cid 修正 */
  trackDurationSec: number | null
  candidate: MetaCandidate
}

/**
 * 计算一条曲库候选的匹配置信度：MIN(清洗上限, 0.5×标题 + 0.3×歌手 + 0.1×时长 + 排名加成)。
 * 命中一票否决（时长严重不符 / 歌手强冲突）直接判 0；时长或歌手缺失给中性 0.5 避免误杀。
 */
export function scoreMatch(input: ScoreInput): MatchScoreInfo {
  const { cleanedTitle, cleanedArtist, cleanConfidence, trackDurationSec, candidate } = input
  const cleanCap = cleanCapOf(cleanConfidence)
  const sTitle = titleScore(cleanedTitle, candidate.title)
  const sArtist = artistScore(cleanedArtist, candidate.artist ?? '')

  // 时长：任一侧缺失时给中性 0.5 且不触发否决，否则平台不返回时长的曲目会被全部丢弃
  const d1 = Number(trackDurationSec) > 0 ? Number(trackDurationSec) : 0
  const d2 = Number(candidate.duration) > 0 ? Number(candidate.duration) : 0
  const durationMissing = !d1 || !d2
  const diff = durationMissing ? 0 : Math.abs(d1 - d2)
  const sDuration = durationMissing ? 0.5 : diff <= 3 ? 1.0 : diff <= 10 ? 0.6 : 0.0

  const rank = candidate.rank ?? 99
  const rankBonus = rank === 0 ? 0.1 : rank <= 2 ? 0.05 : 0.0
  const baseScore = 0.5 * sTitle + 0.3 * sArtist + 0.1 * sDuration

  // 一票否决
  let veto: string | null = null
  if (!durationMissing && diff > 30) {
    veto = `时长严重不符（相差 ${Math.round(diff)} 秒，疑似同名不同版本）`
  }
  const a = norm(cleanedArtist)
  const b = norm(candidate.artist ?? '')
  if (!veto && a && isWhitelistArtist(cleanedArtist) && b && !b.includes(a) && !a.includes(b)) {
    veto = `歌手强冲突（清洗出「${cleanedArtist}」，平台候选为「${candidate.artist}」）`
  }

  const score = veto
    ? 0
    : Math.min(1, Math.max(0, Math.min(cleanCap, baseScore + rankBonus)))

  return {
    score,
    cleanCap,
    baseScore,
    rankBonus,
    sTitle,
    sArtist,
    sDuration,
    durationMissing,
    veto,
    cleanConfidence,
  }
}
