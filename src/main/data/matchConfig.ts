/**
 * 匹配清洗配置：data 目录下单个 match_rule.json。
 *
 * 文件内分 noise / priority / artists 三段；对外 API 仍以三个逻辑文件名呈现，
 * IPC 与设置页无需改动。设置页保存后调用 reloadMatchConfig() 立即生效。
 *
 * @file matchConfig.ts
 * @description 管理 match_rule.json 中清洗词 / 优先级规则 / 歌手白名单三段的读写与内存缓存
 * @dependencies node:fs、node:path、../utils/cacheDir、./settingsFile
 * @usedBy ipc.ts、data/matchEngine.ts、data/matchScoring.ts、bilibili/lyrics.ts、data/backup.ts
 * @note 三段在内存缓存，保存后 reloadMatchConfig() 或 saveMatchConfig* 才生效；
 *       isWhitelistArtist 严格/宽松档由设置项 artistWhitelistMode 决定
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAppDataDir } from '../utils/cacheDir'
import { settingsFileStore } from './settingsFile'

/** match_rule.json 结构版本 */
export const MATCH_CONFIG_SCHEMA_VERSION = 1

/** 一条优先提取规则：命中 pattern 后按 action 处理，confidence 决定该规则的置信度档 */
export interface PriorityRule {
  id: string
  pattern: string
  action: 'extract_title' | 'split_title_artist' | 'remove'
  confidence: 'high' | 'medium' | 'low'
  description: string
}

/** 噪声词配置段 */
export interface NoiseConfig {
  schema_version: number
  words: string[]
}

/** 优先提取规则配置段 */
export interface PriorityConfig {
  schema_version: number
  rules: PriorityRule[]
}

/** 歌手白名单配置段 */
export interface ArtistsConfig {
  schema_version: number
  artists: string[]
}

const DEFAULT_NOISE: NoiseConfig = {
  schema_version: MATCH_CONFIG_SCHEMA_VERSION,
  words: [
    '4K', '8K', '1080P', '720P', '2160P', '60帧', 'Hi-Res', 'HiRes', 'HiFi', '无损',
    '全景声', '杜比视界', '杜比全景声', '杜比', '蓝光', '黑胶', 'FLAC', 'WAV',
    '有字幕', '有字', '无字幕', '无字', 'muxed', 'MUX', '字幕', '动态歌词', '滚动歌词',
    '官方版', '官方', '完整版', '纯音乐', '伴奏', '翻唱', 'cover', 'MV', '修复',
    '高清', '超清', '480P', '重制', '自制', '搬运', '转载',
  ],
}

const DEFAULT_PRIORITY: PriorityConfig = {
  schema_version: MATCH_CONFIG_SCHEMA_VERSION,
  rules: [
    {
      id: 'book_title',
      pattern: '《([^》]+)》',
      action: 'extract_title',
      confidence: 'high',
      description: '《》里一般是歌曲名，优先提取；若匹配到多个取第一个非空结果',
    },
    {
      id: 'dash',
      pattern: '(.+?)\\s[-–—]\\s(.+)',
      action: 'split_title_artist',
      confidence: 'high',
      description: '- 前后一般是歌曲名和歌手名；结合歌手白名单判断哪边是歌曲名',
    },
    {
      id: 'bracket',
      pattern: '【[^】]*】',
      action: 'remove',
      confidence: 'low',
      description: '【】中一般清洗掉；但先执行《》提取，若【】内含《》或白名单歌手优先提取',
    },
  ],
}

const DEFAULT_ARTISTS: ArtistsConfig = {
  schema_version: MATCH_CONFIG_SCHEMA_VERSION,
  artists: [ '周杰伦'],
}

interface MatchRuleFile {
  schema_version: number
  noise: NoiseConfig
  priority: PriorityConfig
  artists: ArtistsConfig
}

/** 逻辑文件名 → match_rule.json 里的段名 */
const SEGMENT: Record<string, keyof Omit<MatchRuleFile, 'schema_version'>> = {
  'noise.json': 'noise',
  'priority.json': 'priority',
  'artists.json': 'artists',
}

export type MatchConfigName = keyof typeof SEGMENT

/** 返回三段配置的默认值（噪声词 / 优先规则 / 白名单歌手），供首次创建与重置使用 */
function defaults(): MatchRuleFile {
  return {
    schema_version: MATCH_CONFIG_SCHEMA_VERSION,
    noise: DEFAULT_NOISE,
    priority: DEFAULT_PRIORITY,
    artists: DEFAULT_ARTISTS,
  }
}

/** 配置所在目录（应用数据目录） */
export function getMatchDir(): string {
  return getAppDataDir()
}

/** 单文件 match_rule.json 的完整路径 */
export function getMatchRulePath(): string {
  return join(getAppDataDir(), 'match_rule.json')
}

/**
 * 读取 match_rule.json 并逐段校验：缺失的段用默认值补齐；文件不存在或损坏时返回完整默认配置。
 * 顶层 schema_version 只记录、不触发旧版迁移。
 */
function readFile(): MatchRuleFile {
  const d = defaults()
  try {
    if (!existsSync(getMatchRulePath())) return d
    const raw = JSON.parse(readFileSync(getMatchRulePath(), 'utf8')) as Partial<MatchRuleFile>
    return {
      schema_version: raw.schema_version ?? MATCH_CONFIG_SCHEMA_VERSION,
      noise: raw.noise ?? d.noise,
      priority: raw.priority ?? d.priority,
      artists: raw.artists ?? d.artists,
    }
  } catch {
    return d
  }
}

/** 原子写入 match_rule.json（.tmp + rename） */
function writeFile(data: MatchRuleFile): void {
  const target = getMatchRulePath()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, target)
}

/** 首次运行时创建默认 match_rule.json，已存在则不动 */
function ensureDefaults(): void {
  if (!existsSync(getMatchRulePath())) writeFile(defaults())
}

let noiseCache: NoiseConfig = DEFAULT_NOISE
let priorityCache: PriorityConfig = DEFAULT_PRIORITY
let artistsCache: ArtistsConfig = DEFAULT_ARTISTS
let loaded = false

/** 懒加载三段配置到内存缓存，loaded 标记保证只读盘一次 */
function load(): void {
  if (loaded) return
  ensureDefaults()
  const data = readFile()
  noiseCache = data.noise
  priorityCache = data.priority
  artistsCache = data.artists
  loaded = true
}

/** 保存后调用，让 match_rule.json 的修改立即生效 */
export function reloadMatchConfig(): void {
  loaded = false
  noiseCache = DEFAULT_NOISE
  priorityCache = DEFAULT_PRIORITY
  artistsCache = DEFAULT_ARTISTS
  load()
}

/** 读取噪声词列表，过滤空项 */
export function getNoiseWords(): string[] {
  load()
  return (noiseCache.words ?? []).filter((w) => typeof w === 'string' && w.trim())
}

/** 读取全部优先提取规则（保持配置顺序） */
export function getPriorityRules(): PriorityRule[] {
  load()
  return priorityCache.rules ?? []
}

/** 按 id 查单条优先提取规则 */
export function getPriorityRule(id: string): PriorityRule | undefined {
  return getPriorityRules().find((r) => r.id === id)
}

/** 读取歌手白名单，过滤空项 */
export function getWhitelistArtists(): string[] {
  load()
  return (artistsCache.artists ?? []).filter((a) => typeof a === 'string' && a.trim())
}

/**
 * 判断歌手是否在白名单：strict 模式要求精确相等（忽略大小写），
 * loose 模式下双向包含也算命中。模式由设置项 artistWhitelistMode 决定。
 */
export function isWhitelistArtist(name: string): boolean {
  const n = (name ?? '').trim().toLowerCase()
  if (!n) return false
  const strict = settingsFileStore.getSettings().artistWhitelistMode === 'strict'
  return getWhitelistArtists().some((a) => {
    const w = a.trim().toLowerCase()
    if (!w) return false
    return strict ? n === w : (n === w || n.includes(w) || w.includes(n))
  })
}

/** 设置页读取：把单文件拆成三个逻辑文件文本，界面无需改动 */
export function listMatchConfigFiles(): { name: MatchConfigName; path: string; content: string }[] {
  ensureDefaults()
  const data = readFile()
  return (Object.keys(SEGMENT) as MatchConfigName[]).map((name) => ({
    name,
    path: getMatchRulePath(),
    content: JSON.stringify(data[SEGMENT[name]], null, 2),
  }))
}

/** 设置页保存：把一个逻辑段的文本写回单文件对应段；JSON 非法时抛错 */
export function saveMatchConfig(name: string, content: string): void {
  if (!(name in SEGMENT)) throw new Error(`未知配置：${name}`)
  JSON.parse(content)
  const data = readFile()
  data[SEGMENT[name]] = JSON.parse(content)
  writeFile(data)
  reloadMatchConfig()
}

/** 备份导出：返回整个 match_rule.json 文本 */
export function getMatchRuleText(): string {
  ensureDefaults()
  return readFileSync(getMatchRulePath(), 'utf8')
}

/** 备份导入：整体写回单文件；JSON 非法时抛错 */
export function writeMatchRuleText(text: string): void {
  const parsed = JSON.parse(text) as Partial<MatchRuleFile>
  if (!parsed || typeof parsed !== 'object') throw new Error('match_rule.json 内容非法')
  const target = getMatchRulePath()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, target)
  reloadMatchConfig()
}

/** 写回单段配置并立即 reload，保证内存缓存与文件一致 */
function atomicWrite(kind: 'noise' | 'priority' | 'artists', value: unknown): void {
  const data = readFile()
  data[kind] = value as any
  writeFile(data)
  reloadMatchConfig()
}

/** 结构化读取三段，供表单化设置页使用 */
export function getMatchConfigStructured(): {
  noise: NoiseConfig
  priority: PriorityConfig
  artists: ArtistsConfig
} {
  load()
  return {
    noise: { schema_version: MATCH_CONFIG_SCHEMA_VERSION, words: [...noiseCache.words] },
    priority: { schema_version: MATCH_CONFIG_SCHEMA_VERSION, rules: priorityCache.rules.map((r) => ({ ...r })) },
    artists: { schema_version: MATCH_CONFIG_SCHEMA_VERSION, artists: [...artistsCache.artists] },
  }
}

/** 表单保存单个配置 */
export function saveMatchConfigStructured(
  kind: 'noise' | 'priority' | 'artists',
  value: NoiseConfig | PriorityConfig | ArtistsConfig,
): void {
  atomicWrite(kind, value)
}

/** 恢复单个 / 全部配置为默认值 */
export function resetMatchConfig(kind?: 'noise' | 'priority' | 'artists'): void {
  ensureDefaults()
  if (!kind) {
    writeFile(defaults())
    reloadMatchConfig()
    return
  }
  if (kind === 'noise') atomicWrite('noise', DEFAULT_NOISE)
  else if (kind === 'priority') atomicWrite('priority', DEFAULT_PRIORITY)
  else atomicWrite('artists', DEFAULT_ARTISTS)
}

export { DEFAULT_NOISE, DEFAULT_PRIORITY, DEFAULT_ARTISTS }
