/**
 * settings.json：应用设置与界面状态（settings / uiConfig）。
 * 与 user-info.json、bbsound.db 分开，清缓存不会丢。
 *
 * @file settingsFile.ts
 * @description 管理 settings.json 中应用设置与界面状态（uiConfig）的读写，并提供 DEFAULT_SETTINGS
 * @dependencies node:fs、node:path、../../bridge/types、../utils/cacheDir
 * @usedBy index.ts、store.ts、proxy.ts、httpFetch.ts、mediaCache.ts、bilibili/client.ts、bilibili/lyrics.ts、data/db.ts、data/matchConfig.ts
 * @note 读取直接返回文件内容，不合并旧配置；写入用 .tmp + rename 原子替换
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_AUDIO_QUALITY,
  DEFAULT_LYRICS_CONFIDENCE_THRESHOLD,
  DEFAULT_LYRICS_FONT_SIZE,
  DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
  DEFAULT_MATCH_PENDING_THRESHOLD,
  type AppSettings,
} from '../../bridge/types'
import { getAppDataDir } from '../utils/cacheDir'

/** 界面状态：各视图分组可见性 / 模式 / 上次歌单 / 单曲歌词偏移 */
export interface UiConfig {
  visibleGroups?: Record<string, number[]>
  groupMode?: Record<string, 'group' | 'all'>
  lastPlaylistId?: string
  /** 单曲歌词偏移（秒），key 为 musicId；与全局偏移叠加 */
  lyricsOffsets?: Record<string, number>
}

interface SettingsFile {
  settings: AppSettings
  uiConfig: UiConfig
}

/** 应用设置默认值，文件缺失 / 损坏时回退这里 */
export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'system',
  lyricsSource: 'qq',
  // 默认 Hi-Res；没有对应音轨或未开通大会员时按档位静默降级
  audioQuality: DEFAULT_AUDIO_QUALITY,
  showDesktopLyrics: false,
  volume: 0.5,
  playMode: 'sequence',
  searchSingleOnlyAdd: true,
  lyricsConfidenceThreshold: DEFAULT_LYRICS_CONFIDENCE_THRESHOLD,
  hotkeys: {
    playPause: 'CommandOrControl+Alt+P',
    next: 'CommandOrControl+Alt+Right',
    prev: 'CommandOrControl+Alt+Left',
    volumeUp: 'CommandOrControl+Alt+Up',
    volumeDown: 'CommandOrControl+Alt+Down',
  },
  // 快捷键默认关闭：避免与系统或其他软件抢键，需要时用户手动开启
  hotkeysEnabled: false,
  cacheSizeMB: 512,

  // 播放行为
  defaultVolume: 0.5,
  rememberVolume: true,
  autoNextOnEnd: true,
  retryOnFailure: false,
  preloadNext: true,
  fadeMs: 200,

  // 歌词显示
  showLyrics: true,
  lyricsLowConfidenceFallback: true,
  lyricsFontSize: DEFAULT_LYRICS_FONT_SIZE,
  lyricsScrollMode: 'smooth',
  lyricsShowTranslation: true,

  // 匹配
  autoMatchEnabled: true,
  matchAutoAdoptThreshold: DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
  matchPendingThreshold: DEFAULT_MATCH_PENDING_THRESHOLD,
  artistWhitelistMode: 'loose',
  searchCacheHours: 24,

  // 网络
  requestTimeoutMs: 15000,
  requestRetries: 1,
  concurrency: 3,
  proxyMode: 'system',
  proxyUrl: '',

  // 界面 / 启动 / 封面
  listFields: { title: true, artist: true, duration: true },
  startupRestorePlaylist: true,
  startupMinimizeToTray: false,
  myPlaylistMatchCoverFirst: true,
  lyricsSourcePriority: ['qq', 'netease', 'kugou'],
}

/** 返回 settings.json 的绝对路径 */
const file = () => join(getAppDataDir(), 'settings.json')

/**
 * 读取 settings.json；文件不存在或损坏时返回 DEFAULT_SETTINGS + 空 uiConfig 的副本。
 * 注意：这里是整份返回、不做逐字段旧配置合并（不做旧兼容）。
 */
function read(): SettingsFile {
  try {
    if (!existsSync(file())) return { settings: { ...DEFAULT_SETTINGS }, uiConfig: {} }
    const data = JSON.parse(readFileSync(file(), 'utf8')) as SettingsFile
    return data
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, uiConfig: {} }
  }
}

/** 原子写入 settings.json（.tmp + rename），避免半写文件 */
function write(data: SettingsFile): void {
  const target = file()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, target)
}

/** settings.json 读写门面：设置与界面状态分开读写、互不影响 */
export const settingsFileStore = {
    /** 读取应用设置；损坏文件回退到 DEFAULT_SETTINGS */
  getSettings(): AppSettings {
    return read().settings
  },
    /** 覆盖写入应用设置，保留文件里已有的 uiConfig 部分 */
  setSettings(settings: AppSettings): void {
    const data = read()
    data.settings = settings
    write(data)
  },
    /** 读取界面状态（各视图分组可见性、上次歌单、单曲歌词偏移等） */
  getUiConfig(): UiConfig {
    return read().uiConfig
  },
    /** 覆盖写入界面状态，保留文件里已有的 settings 部分 */
  setUiConfig(uiConfig: UiConfig): void {
    const data = read()
    data.uiConfig = uiConfig
    write(data)
  },
}

/** 供 UI 展示 / 排障用：返回 settings.json 的实际落盘路径 */
export function getSettingsPath(): string {
  return file()
}
