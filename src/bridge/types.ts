/**
 * @file types.ts
 * @description 主进程与渲染进程共享的类型定义，所有跨进程数据结构都在此定义，保证两端类型一致：Track / Playlist / TrackMeta / AppSettings / QQImport*（含手动匹配字段）/ IPC_CHANNELS 等类型与常量。
 * @dependencies 无（纯类型与常量定义，不依赖其他模块）
 * @usedBy bridge/preload.ts、bridge/ipcClient.ts、主进程 ipc.ts / data/db.ts / bilibili/api.ts / qqmusic/api.ts 等、渲染进程 store.ts / App.tsx 及各页面与浮层
 * @note IPC_CHANNELS 必须与主进程 ipc.ts 注册的通道保持一致；AUDIO_QUALITY_TIERS 为五档音质，默认 Hi-Res，无对应音轨或非大会员时静默降级。
 */

/** 统一 IPC 响应结构 */
export interface IpcResult<T> {
  ok: boolean
  data?: T
  error?: { code: number; message: string; type?: string }
}

/** 曲目（播放列表中的一项） */
export interface Track {
  /** 唯一标识：bvid:cid */
  id: string
  bvid: string
  cid: number
  title: string
  artist: string
  /** 封面图地址 */
  cover: string
  /** 时长（秒） */
  duration: number
  /** 分P序号（从 1 开始） */
  page: number
  /** UP 主 mid */
  mid?: number
  videos?: number
}

/** B 站搜索结果项 */
export interface SearchVideo {
  bvid: string
  title: string
  author: string
  mid: number
  pic: string
  duration: string
  play: number
  description?: string
  /** 搜索结果类型（ketang 等需过滤） */
  type?: string
  /** B 站分区 id：QQ 音乐歌单匹配时用于过滤翻唱/音MAD 等黑名单分区 */
  typeid?: string | number
}

/** 逐字歌词中的一个字 */
export interface LyricWord {
  time: number
  text: string
}

/** 一行歌词 */
export interface LyricLine {
  /** 该行起始时间（秒） */
  time: number
  /** 该行结束时间（秒） */
  endTime: number
  /** 原文 */
  text: string
  /** 逐字时间戳（存在则用它做逐字高亮） */
  words?: LyricWord[]
  /** 翻译 */
  translation?: string
  /** 罗马音 */
  romaji?: string
}

/** 歌词数据：逐行 / 逐字时间轴、翻译与罗马音，播放与显示共用 */
export interface LyricData {
  lines: LyricLine[]
  source: 'netease' | 'qq' | 'kugou' | 'local' | 'bilibili'
  title?: string
  artist?: string
  /** 曲库匹配到的封面（用于修复底部状态栏 / 歌词页封面） */
  cover?: string
  offset: number
}

/** 本地歌单 */
export interface Playlist {
  id: string
  name: string
  tracks: Track[]
  createdAt: number
  updatedAt: number
  /** 来源：本地创建 / 从 B 站同步 / 从 QQ 音乐歌单导入 */
  source: 'local' | 'bilibili' | 'qq'
  /** 场景类型：my 我的歌单（匹配封面优先）/ favorites 收藏 / subscription 订阅合集（B站原始） */
  type?: 'my' | 'favorites' | 'subscription'
  /** 关联的 B 站收藏夹 id */
  biliFavId?: number
}

/** QQ 音乐歌单导入：一条匹配结果（B 站可播放曲目 + 对应的 QQ 音乐原始信息） */
export interface QQImportedItem {
  /** B 站可播放曲目；未匹配时为空，留给渲染层手动选择 */
  track: Track | null
  /** QQ 音乐原始信息：songId 是 QQ 歌曲 mid，用于精确取 QQ 歌词 */
  qq: { title: string; artist: string; cover: string; duration: number; songId: string }
  /** 匹配来源：自动预匹配 / 用户手动选择 */
  matchedBy?: 'auto' | 'manual'
}

/** QQ 音乐歌单导入进度 */
export interface QQImportProgress {
  total: number
  done: number
  matched: number
  failed: number
  status: string
}

/** QQ 音乐歌单导入结果 */
export interface QQImportResult {
  name: string
  total: number
  items: QQImportedItem[]
  unmatched: number
  cancelled: boolean
}

/** 播放模式：顺序 / 列表循环 / 单曲循环 / 随机 */
export type PlayMode = 'sequence' | 'loop' | 'single' | 'shuffle'

/** 播放队列持久化快照（queue.json）：只存列表与索引，启动恢复但不自动播放 */
export interface QueueSnapshot {
  queue: Track[]
  nextUp: Track[]
  currentIndex: number
  currentFromNextUp: boolean
  playMode: PlayMode
  updatedAt: number
}

/** B 站字幕条目 */
export interface SubtitleItem {
  from: number
  to: number
  content: string
  location?: number
}

/** 视频章节 */
export interface VideoChapter {
  from: number
  to: number
  title: string
}

/** 视频分P */
export interface VideoPage {
  cid: number
  page: number
  part: string
  duration: number
  first_frame?: string
}

/** 音频流信息 */
export interface AudioStream {
  url: string
  quality: number
  type: 'dash' | 'mp4'
  /** 该 url 的过期时间戳（毫秒） */
  expiresAt: number
  backupUrls?: string[]
}

/** 用户信息 */
export interface UserInfo {
  mid: number
  name: string
  face: string
  isLogin: boolean
  level?: number
  vip?: boolean
}

/** 登录二维码 */
export interface LoginQrcode {
  url: string
  qrcodeKey: string
}

/** 短信登录所需的极验验证码配置 */
export interface SmsCaptcha {
  token: string
  gt: string
  challenge: string
  type: string
}

/** 极验校验结果 */
export interface GeetestValidate {
  challenge: string
  validate: string
  seccode: string
}

/** Web 密码登录所需的 RSA 公钥与加盐值 */
export interface WebLoginKey {
  hash: string
  key: string
}

/** 曲库元数据候选（网易云 / QQ 音乐 / 酷狗） */
export interface MetaCandidate {
  title: string
  artist: string
  cover?: string
  source: 'netease' | 'qq' | 'kugou'
  songId: string
  /** 曲库搜索结果中的序号（越小越靠前 / 越热门），用于「播放量高」近似 */
  rank?: number
  /** 平台候选曲目的时长（秒），用于 S_duration；平台未返回时为空 */
  duration?: number
  /** 是否疑似原唱（不含翻唱 / Live / DJ / 伴奏等标记） */
  original?: boolean
  /** 专辑名，用于识别现场版与展示 */
  album?: string
  /** 副标题（QQ 音乐常把 Live / DJ 等版本信息放在这里） */
  subtitle?: string
}

/** 信息选择时写入 music 的封面来源（平台名 + URL）；歌词来源只由 lyrics 表决定 */
export interface ManualConfirmSources {
  coverSource?: string
  coverSourceUrl?: string
}

/** 信息选择面板的一次保存：候选/手写名字/来源各自落到不同列 */
export interface InfoSelectionInput {
  /** 手写的「使用的歌曲名 / 歌手名」 */
  edit: { title: string; artist: string; cover: string }
  /** 选中的曲库候选，写入 match_* 系列；未选则不动 match_* */
  candidate: MetaCandidate | null
  sources?: ManualConfirmSources
}

/** 曲库匹配到的歌曲元数据（或用户手动修改后的信息） */
export interface TrackMeta {
  title: string
  artist: string
  cover?: string
  source: 'netease' | 'qq' | 'kugou' | 'bilibili'
  songId?: string
  /** 用户手动锁定后不再被自动匹配覆盖 */
  manual?: boolean
  /** 用户在「信息确认」里确认无误：下次播放直接调用本地歌词缓存 */
  confirmed?: boolean
}

/** 热搜项 */
export interface HotSearch {
  keyword: string
  show: number
}

/** 听歌记录 */
export interface PlayRecord {
  id: string
  trackId: string
  title: string
  artist: string
  cover: string
  playedAt: number
  duration: number
  /** 分P序号：合集的每个 P 各自一条记录 */
  page?: number
}

/** 全局播放快捷键：值为 Electron accelerator 字符串，支持多个修饰键叠加 */
export interface AppHotkeys {
  playPause?: string
  next?: string
  prev?: string
  volumeUp?: string
  volumeDown?: string
}

/** 歌词/曲库平台 */
export type LyricsPlatform = 'netease' | 'qq' | 'kugou'
/** 歌词滚动方式 */
export type LyricsScrollMode = 'smooth' | 'instant' | 'center'
/** 歌手白名单匹配档位：宽松（包含即命中）/ 严格（完全一致） */
export type ArtistWhitelistMode = 'loose' | 'strict'
/** 代理模式 */
export type ProxyMode = 'system' | 'none' | 'manual'

/** 曲目列表可显示字段 */
/** 列表行内显示字段；来源与匹配状态已移到「匹配信息详情」弹窗 */
export interface ListFields {
  title: boolean
  artist: boolean
  duration: boolean
}

/**
 * 匹配置信度打分明细。
 * 公式：Match_Confidence = MIN(Clean_Cap, Base_Score + Rank_Bonus)，任一「一票否决」命中直接归零。
 * 落库到 music.match_score，供「匹配信息详情」展示。
 */
export interface MatchScoreInfo {
  /** 最终得分 0~1 */
  score: number
  cleanCap: number
  baseScore: number
  rankBonus: number
  sTitle: number
  sArtist: number
  sDuration: number
  /** 平台候选或 B 站曲目缺时长：S_duration 取中性 0.5，且不触发时长否决 */
  durationMissing: boolean
  veto: string | null
  /** high / medium-high / medium / low / none */
  cleanConfidence: string
}

/** 我的歌单「匹配信息详情」：只展示人类可读的匹配来源，不暴露原始字段 */
export interface MatchDetail {
  musicId: string
  bvid: string
  cid: number
  page: number
  /** 一、当前生效的显示（COALESCE 后） */
  effective: {
    title: string
    artist: string
    cover: string
    coverSource: 'match' | 'bilibili' | 'none'
    /** 具体来源文案：平台名 + 歌曲 ID，或「B 站合集 / 视频原始封面」 */
    coverSourceLabel: string
    lyricsSource: string | null
    /** 无歌词时为空串，弹窗直接留空，不显示「无歌词」字样 */
    lyricsSourceLabel: string
  }
  /** 信息选择里手写的「使用的歌曲名 / 使用的歌手名」，没写时为 null */
  used: { title: string; artist: string } | null
  /** 二、匹配详情：曲库候选写入 match_* 的结果 */
  matched: { title: string; artist: string; cover: string } | null
  /** 清洗置信度（Clean_Cap 档位值） */
  cleanConfidence: number
  cleanConfidenceLabel: string
  /** 最终 Match_Confidence */
  matchConfidence: number
  matchConfidenceLabel: string
  score: MatchScoreInfo | null
  /** 生效歌词的置信度，没有歌词时为 null */
  lyricsConfidence: number | null
  matchedAt: number | null
  /** 人类可读的匹配来源：QQ音乐 / 网易云音乐 / 酷狗音乐 / 手动确认 / 未匹配 */
  matchSourceLabel: string
  songId: string | null
  /** 三、B 站原始信息（优先首次入库快照） */
  original: { title: string; artist: string; cover: string; duration: number }
  /** 中 / 低置信只存候选时的结果 */
  pendingCandidate: { title?: string; artist?: string; cover?: string; source?: string } | null
}

/**
 * 音质档位：从低到高。value 同时作为设置里的 audioQuality 值，
 * 30216/30232/30280 对应普通音频 id，30250 杜比、30251 Hi-Res 仅用于档位标识。
 */
export const AUDIO_QUALITY_TIERS = [
  { value: 30216, label: '64k', desc: '省流量' },
  { value: 30232, label: '132k', desc: '标准音质' },
  { value: 30280, label: '192k', desc: '高音质 · 需大会员' },
  { value: 30250, label: '杜比', desc: '杜比全景声 · 需大会员' },
  { value: 30251, label: 'Hi-Res', desc: 'Hi-Res 无损 · 需大会员' },
] as const

/** 五档音质枚举值，由 AUDIO_QUALITY_TIERS 提取 */
export type AudioQuality = (typeof AUDIO_QUALITY_TIERS)[number]['value']
/** 默认选 Hi-Res；没有对应音轨或未开通大会员时按档位静默降级 */
export const DEFAULT_AUDIO_QUALITY: AudioQuality = 30251

/** 默认设置：主进程、渲染层与 UI 兜底共用 */
export const DEFAULT_LYRICS_CONFIDENCE_THRESHOLD = 0.5
/** 歌词默认字号（px） */
export const DEFAULT_LYRICS_FONT_SIZE = 20
/** 匹配置信度自动采纳线：>= 此值直接写 match_* */
export const DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD = 0.7
/** 匹配置信度待确认线：>= 此值存候选，低于则丢弃 */
export const DEFAULT_MATCH_PENDING_THRESHOLD = 0.5
/** cleaned_title 置信度达到该档才作为 used_title，低于它才回退 bl_title */
export const DEFAULT_CLEAN_TITLE_MIN_CONFIDENCE = 0.85

/** 应用设置：缺省字段由 DEFAULT_SETTINGS 补齐 */
export interface AppSettings {
  theme: 'light' | 'dark' | 'system'
  lyricsSource: LyricsPlatform
  /** 五档音质：30216 / 30232 / 30280 / 30250 / 30251 */
  audioQuality: AudioQuality
  showDesktopLyrics: boolean
  volume: number
  playMode: PlayMode
  /** 搜索结果单击只追加这一首到队列（不替换上下文） */
  searchSingleOnlyAdd?: boolean
  /** 高置信度搜索歌词门槛（0~1），默认 0.5；低于此值的搜索歌词仅作候选 */
  lyricsConfidenceThreshold?: number
  /** 全局播放快捷键（可多个键叠加） */
  hotkeys?: AppHotkeys
  /** 媒体缓存上限（MB，0~5120，0 表示关闭），音源与封面共用这一个上限 */
  cacheSizeMB?: number
  cdn?: string

  /* ---------- 播放行为 ---------- */
  /** 默认音量 0~1（默认 0.5） */
  defaultVolume?: number
  /** 音量记忆：记住上次退出时的音量，下次启动恢复 */
  rememberVolume?: boolean
  /** 播放结束后自动下一首（顺序模式也继续） */
  autoNextOnEnd?: boolean
  /** 播放失败自动重试；默认 false = 暂停并提示、不重试 */
  retryOnFailure?: boolean
  /** 预加载下一首音源地址，默认开启；网络差可关 */
  preloadNext?: boolean
  /** 淡入淡出时长 ms：0 / 200 / 500 */
  fadeMs?: number

  /* ---------- 歌词显示 ---------- */
  /** 歌词显示总开关；关闭时歌词页不渲染歌词行 */
  showLyrics?: boolean
  /** 低置信歌词兜底：关闭后低置信 search 歌词不生效 */
  lyricsLowConfidenceFallback?: boolean
  /** 歌词字号 px */
  lyricsFontSize?: number
  /** 歌词滚动方式 */
  lyricsScrollMode?: LyricsScrollMode
  /** 显示翻译 / 罗马音 */
  lyricsShowTranslation?: boolean

  /* ---------- 匹配 ---------- */
  /** 自动匹配总开关，默认开启；关闭后不再自动查曲库 */
  autoMatchEnabled?: boolean
  /** 高置信自动采纳阈值（0~1），默认 0.7 */
  matchAutoAdoptThreshold?: number
  /** 中置信待确认阈值（0~1），默认 0.5 */
  matchPendingThreshold?: number
  /** 歌手白名单宽松 / 严格档 */
  artistWhitelistMode?: ArtistWhitelistMode
  /** 曲库搜索结果缓存小时数，0 表示不缓存，默认 24 */
  searchCacheHours?: number

  /* ---------- 网络 ---------- */
  /** 单次请求超时 ms，默认 15000 */
  requestTimeoutMs?: number
  /** 网络失败重试次数，默认 1 */
  requestRetries?: number
  /** 并发请求数，默认 3 */
  concurrency?: number
  proxyMode?: ProxyMode
  proxyUrl?: string

  /* ---------- 界面 / 启动 / 封面 ---------- */
  listFields?: ListFields
  /** 启动恢复上次打开的歌单（不恢复播放位置），默认开启 */
  startupRestorePlaylist?: boolean
  /** 启动即最小化到托盘，默认关闭 */
  startupMinimizeToTray?: boolean
  /** 我的歌单封面优先 match_cover，默认开启；收藏/订阅始终用 B 站原封面 */
  myPlaylistMatchCoverFirst?: boolean

  /* ---------- 平台与快捷键 ---------- */
  /** 歌词/曲库平台优先顺序，靠前优先，避免多选时优先级不明确 */
  lyricsSourcePriority?: LyricsPlatform[]
  /** 全局快捷键总开关，默认关闭（避免与系统/其他软件冲突） */
  hotkeysEnabled?: boolean
}

/** 媒体缓存使用情况 */
export interface CacheStats {
  audioBytes: number
  coverBytes: number
  totalBytes: number
  limitBytes: number
  audioFiles: number
  coverFiles: number
}

/** 匹配清洗配置文件（设置页直接编辑 JSON 文本） */
export interface MatchConfigFile {
  name: string
  path: string
  content: string
}

/** 目录状态（数据 / 缓存位置与写权限降级提示） */
export interface DirStatus {
  dataDir: string
  cacheDir: string
  writable: boolean
  fallback: boolean
  error?: string
}

/** 歌词来源枚举（lyrics 表 source 字段） */
export type LyricsSource = 'search' | 'bilibili_subtitle' | 'manual' | 'imported'

/** 手动「更改信息」写入的匹配字段（不覆盖原始 title/artist/cover） */
export interface ManualMetaEdit {
  matchTitle: string
  matchArtist: string
  matchCover: string
}

/**
 * 备份项选择。
 * 歌词（lyrics 表）作为整体一类：B站字幕在 bl_* 槽位、平台歌词在 source_* 槽位，
 * 两者同处一行，不能拆成独立备份项——单独拆出「字幕表」会在导入的字段过滤上产生 bug。
 */
export interface BackupSelection {
  /** 业务表：歌单 */
  playlists: boolean
  /** 业务表：曲目与匹配信息 */
  music: boolean
  /** 业务表：歌词（含 B站字幕 + 平台/手动歌词，整行备份） */
  lyrics: boolean
  /** 配置：match_rule.json */
  matchRules: boolean
  /** 敏感：用户信息与 Cookie */
  userInfo: boolean
}

/** 导入策略：覆盖 / 合并 / 跳过重复 */
export type ImportStrategy = 'overwrite' | 'merge' | 'skip'

/** 备份 manifest */
export interface BackupManifest {
  schema_version: number
  exportedAt: number
  appVersion: string
  appName: 'BBSound'
  items: string[]
  counts: Record<string, number>
  hashes?: Record<string, string>
}

/** 导入结果统计 */
export interface ImportReport {
  imported: Record<string, number>
  skipped: Record<string, number>
  failed: Record<string, number>
  rollbackPath?: string
}

/** IPC 通道常量 */
export const IPC_CHANNELS = {
  GET_CACHE_DIR: 'app:getCacheDir',
  CHOOSE_CACHE_DIR: 'app:chooseCacheDir',
  RESTART_APP: 'app:restart',
  BILI_REQUEST: 'bili:request',
  QQ_REQUEST: 'qq:request',
  QQ_IMPORT_PROGRESS: 'qq:importProgress',
  // B 站的音源 / 登录 / 用户信息等能力统一走 BILI_REQUEST 的 action 分发，不单独开通道
  GET_LYRICS: 'lyrics:get',
  /** 读库里当前生效歌词（信息选择核对用，不触发网络搜索） */
  GET_ACTIVE_LYRICS: 'lyrics:getActive',
  SEARCH_LYRICS: 'lyrics:search',
  LIST_LYRICS: 'lyrics:list',
  STORE_GET: 'store:get',
  STORE_SET: 'store:set',
  OPEN_LYRICS_WINDOW: 'window:openLyrics',
  CLOSE_LYRICS_WINDOW: 'window:closeLyrics',
  UPDATE_LYRICS: 'lyrics:update',
  SET_TITLE_BAR: 'window:setTitleBar',
  APP_VERSION: 'app:version',
  GET_DATA_PATH: 'app:getDataPath',
  GET_DIR_STATUS: 'app:getDirStatus',
  SAVE_BILI_LYRICS: 'lyrics:saveBili',
  /** 播放阶段补抓 B 站字幕：仅 bl_* 为 None 时抓，每会话每曲最多一次 */
  ENSURE_BILI_SUBTITLES: 'lyrics:ensureSubtitles',
  CLEAR_LYRICS: 'lyrics:clear',
  ADD_PLAY_RECORD: 'records:add',
  /** 曲目入歌单/队列时确保展示快照：填 music + 抓字幕 + 写 song_cache */
  CACHE_ENSURE_TRACK: 'cache:ensureTrack',
  /** 队列快照：变更同步内存镜像 / 启动时读取恢复 */
  QUEUE_SNAPSHOT: 'queue:snapshot',
  QUEUE_RESTORE: 'queue:restore',
  MATCH_CONFIG_LIST: 'matchConfig:list',
  MATCH_CONFIG_SAVE: 'matchConfig:save',
  MATCH_CONFIG_RESET: 'matchConfig:reset',
  META_EDIT: 'meta:editManual',
  META_CLEAR: 'meta:clear',
  META_GET: 'meta:get',
  META_AUTO: 'meta:autoMatch',
  META_DETAIL: 'meta:detail',
  META_CONFIRM: 'meta:confirm',
  META_REMATCH_ONE: 'meta:rematchOne',
  CACHE_STATS: 'cache:stats',
  CACHE_CLEAR: 'cache:clear',
  CACHE_COVER: 'cache:cover',
  HOTKEY_SET: 'hotkeys:set',
  BACKUP_EXPORT: 'backup:export',
  BACKUP_IMPORT: 'backup:import',
  BACKUP_INSPECT: 'backup:inspect',
} as const
