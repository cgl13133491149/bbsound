/**
 * @file ipcClient.ts
 * @description 渲染进程 API 客户端封装：聚合 biliApi / qqApi / lyricsApi / storeApi / matchConfigApi / metaApi / backupApi / windowApi，统一通过 window.electronAPI 调用。
 * @dependencies window.electronAPI（preload 暴露）, ./types
 * @usedBy App.tsx、store.ts、useAudio.ts 及全部视图 / 组件
 * @note toFriendlyError 集中把 IPC 错误映射为可读文案；歌词来源唯一真相源是 lyrics 表，lyricsApi 的 list / bySource / select / clear 均直接读写该表。
 */
import type {
  AppHotkeys,
  AppSettings,
  AudioStream,
  GeetestValidate,
  HotSearch,
  InfoSelectionInput,
  LoginQrcode,
  MetaCandidate,
  PlayRecord,
  Playlist,
  BackupManifest,
  BackupSelection,
  ImportStrategy,
  QQImportProgress,
  QQImportResult,
  SearchVideo,
  SmsCaptcha,
  SubtitleItem,
  Track,
  UserInfo,
  VideoChapter,
  VideoPage,
  WebLoginKey,
} from './types'

/** 直接取 preload 暴露的 API；所有调用经此对象，渲染层不碰 ipcRenderer */
const api = window.electronAPI

/** 将 IPC 错误映射为可读文案 */
export function toFriendlyError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: number } | null)?.code
  if (/network|网络|fetch failed/i.test(message)) return '网络连接失败，请检查网络后重试'
  // B 站对缺失/错误参数常只回一句「请求错误」，翻译成中性可读文案（不要绑定登录语境）
  if (code === -400 || /^请求错误$/.test(message)) {
    return '请求被 B 站拒绝，请稍后重试'
  }
  // 端点下线时 B 站会回 HTML 404，给出可行动提示
  if (/请求失败: 404|404 Not Found/i.test(message)) {
    return '该功能接口已失效，请稍后重试'
  }
  if (code === 86205 || /验证码失效|验证码已失效/.test(message)) {
    return '验证码已失效，请重新获取'
  }
  if (code === -105 || /^验证码错误$/.test(message)) {
    return '验证码错误，请检查后重试'
  }
  if (/cookie|登录|login/i.test(message)) return message
  if (/未找到|暂无歌词/.test(message)) return message
  return message || '操作失败，请稍后重试'
}

/** B 站业务 API：搜索 / 详情 / 分P / 音源 / 字幕 / 收藏 / 登录等，逐一转发到主进程 */
export const biliApi = {
  search: (keyword: string, page = 1) => api.bili<{ result: SearchVideo[]; numPages: number }>('searchVideos', keyword, page),
  videoDetails: (bvid: string) => api.bili<any>('getVideoDetails', bvid),
  pageList: (bvid: string) => api.bili<VideoPage[]>('getPageList', bvid),
  audioStream: (bvid: string, cid: number, quality?: number) =>
    api.bili<AudioStream>('getAudioStream', bvid, cid, quality),
  subtitles: (bvid: string, cid: number) => api.bili<SubtitleItem[]>('getSubtitles', bvid, cid),
  chapters: (bvid: string, cid: number) => api.bili<VideoChapter[]>('getChapters', bvid, cid),
  favoritePlaylists: (mid: number) => api.bili<any[]>('getFavoritePlaylists', mid),
  favoriteContents: (id: number, pn = 1) => api.bili<any>('getFavoriteContents', id, pn),
  collections: (mid: number, pn = 1) => api.bili<any>('getCollections', mid, pn),
  collectionContents: (seasonId: number) => api.bili<any>('getCollectionContents', seasonId),
  watchLater: () => api.bili<any[]>('getWatchLater'),
  followingVideos: (pn = 1) => api.bili<any[]>('getFollowingVideos', pn),
  userVideos: (mid: number, pn = 1) => api.bili<any>('getUserVideos', mid, pn),
  hotSearches: () => api.bili<HotSearch[]>('getHotSearches'),
  suggestions: (term: string) => api.bili<any[]>('getSearchSuggestions', term),
  userInfo: () => api.bili<UserInfo>('getUserInfo'),
  loginStatus: () => api.bili<UserInfo>('getLoginStatus'),
  loginQrcode: () => api.bili<LoginQrcode>('getLoginQrcode'),
  pollQrcode: (key: string) =>
    api.bili<{ status: string; userInfo?: UserInfo }>('pollLoginQrcode', key),
  loginWithCookie: (cookie: string) => api.bili<UserInfo>('loginWithCookie', cookie),
  smsCaptcha: () => api.bili<SmsCaptcha>('getSmsCaptcha'),
  checkGeetest: (gt: string) => api.bili<boolean>('checkGeetestAvailable', gt),
  webLoginKey: () => api.bili<WebLoginKey>('getWebLoginKey'),
  sendSmsCode: (tel: string, captcha: SmsCaptcha, geetest: GeetestValidate) =>
    api.bili<string>('sendSmsCode', tel, captcha, geetest),
  loginWithSms: (tel: string, code: string, captchaKey: string) =>
    api.bili<UserInfo>('loginWithSms', tel, code, captchaKey),
  loginWithPassword: (
    username: string,
    password: string,
    key: WebLoginKey,
    captcha: SmsCaptcha,
    geetest: GeetestValidate,
  ) => api.bili<UserInfo>('loginWithPassword', username, password, key, captcha, geetest),
  logout: () => api.bili<void>('logout'),
  comments: (oid: number, pn = 1) => api.bili<any>('getComments', oid, pn),
  favoriteVideo: (fid: number, bvid: string, add: boolean) =>
    api.bili<void>('favoriteVideo', fid, bvid, add),
  testCdn: () => api.bili<{ node: string; latency: number }[]>('testCdnNodes'),
  resolveLink: (input: string) => api.bili<string | null>('resolveVideoLink', input),
  resolveImportLink: (input: string) =>
    api.bili<{
      type: 'video' | 'favorite' | 'collection'
      bvid?: string
      favoriteId?: number
      collectionId?: number
      title?: string
    } | null>('resolveImportLink', input),
}

/** QQ 音乐歌单导入 API：解析链接 / 导入 / 取消 / 监听进度 */
export const qqApi = {
  /** 判断输入是否是 QQ 音乐歌单链接 / id */
  parsePlaylistInput: (input: string) => api.qq<string | null>('parsePlaylistInput', input),
  /** 导入 QQ 音乐歌单并自动预匹配 B 站曲目（未命中的行 track 为 null） */
  importPlaylist: (input: string) => api.qq<QQImportResult>('importPlaylist', input),
  /** 手动匹配：按关键词搜 B 站视频（无 Cookie，与自动匹配一致） */
  searchVideos: (keyword: string) => api.qq<SearchVideo[]>('searchVideos', keyword),
  /** 手动匹配：把用户点选的 B 站视频组装成可播放曲目 */
  resolveVideo: (video: SearchVideo, duration: number) =>
    api.qq<Track | null>('resolveVideo', video, duration),
  cancelImport: () => api.qq<void>('cancelImport'),
  onImportProgress: (cb: (progress: QQImportProgress) => void) => api.onQQImportProgress(cb),
}

/** 歌词 API：列表 / 按来源选 / 搜索 / 手动保存 / 清除，直接读写 lyrics 表 */
export const lyricsApi = {
  match: (title: string, artist: string) => api.getLyrics(title, artist),
  search: (keyword: string) => api.searchLyrics(keyword),
  byId: (id: number) => api.getLyricById(id),
  /** 三大曲库并行搜索标准歌名 / 歌手 */
  searchMeta: (keyword: string) => api.bili<MetaCandidate[]>('searchTrackMeta', keyword),
  /** 从 B 站标题智能解析歌名 / 歌手并返回曲库候选（听歌识曲的轻量替代） */
  smartRecognize: (title: string) =>
    api.bili<{ title: string; artist: string; candidates: MetaCandidate[] }>('smartRecognize', title),
  /** 按用户选定的曲库候选精确取歌词，不再走模糊匹配 */
  byCandidate: (c: MetaCandidate) => api.bili<any>('getLyricByCandidate', c),
  /** 该曲目歌词库里已有的来源（信息选择里没有歌词的来源置灰） */
  list: (trackId: string) => api.listLyrics(trackId),
  /** 直接取歌词库里该来源的歌词，避免搜索覆盖已入库版本 */
  bySource: (trackId: string, source: string) => api.getLyricsBySource(trackId, source),
  /** 读库里当前生效歌词（信息选择核对用，不联网搜索） */
  getActive: (trackId: string) => api.getActiveLyrics(trackId),
  /** 明确选中歌词源：其余候选禁用，播放时使用这一份 */
  select: (trackId: string, source: string) => api.selectLyricsSource(trackId, source),
  /** 清空该曲目的歌词候选（信息选择里歌词选 None） */
  clear: (trackId: string) => api.clearLyrics(trackId),
}

/** 存储 API：设置 / 歌单 / 记录 / 匹配 / 快照等持久化读写 */
export const storeApi = {
  getPlaylists: () => api.storeGet<Playlist[]>('playlists'),
  setPlaylists: (playlists: Playlist[]) => api.storeSet('playlists', playlists),
  getRecords: () => api.storeGet<PlayRecord[]>('playRecords'),
  getSettings: () => api.storeGet<AppSettings>('settings'),
  setSettings: (settings: AppSettings) => api.storeSet('settings', settings),
  addRecord: (record: PlayRecord) => api.addPlayRecord(record),
  clearRecords: () => api.storeSet('playRecords', []),
  /** 入歌单/入队列时确保展示快照，返回按 song_cache 回退后的展示信息 */
  ensureTrackCache: (track: Track) => api.ensureTrackCache(track),
}

/** 匹配清洗配置 API：结构化读写 / 保存 / 恢复默认 / 重新加载 */
export const matchConfigApi = {
  list: () => api.listMatchConfigFiles(),
  save: (name: string, content: string) => api.saveMatchConfig(name, content),
  get: () => api.getMatchConfig(),
  saveStructured: (kind: 'noise' | 'priority' | 'artists', value: unknown) =>
    api.saveMatchConfigStructured(kind, value),
  reset: (kind?: 'noise' | 'priority' | 'artists') => api.resetMatchConfig(kind),
}

/** 曲目 meta API：自动匹配 / 手动写信息 / 清除 / 详情查询 */
export const metaApi = {
  /** 信息选择保存：候选写 match_*，手写名字写 used_*，来源写来源列 */
  edit: (id: string, input: InfoSelectionInput) => api.applyInfoSelection(id, input),
  clear: (id: string) => api.clearMeta(id),
  /** 本地已有匹配结果时直接读取 */
  getLocal: (id: string) => api.getMeta(id),
  /** 匹配信息详情 / 确认 / 单曲强制重新匹配 */
  getDetail: (id: string) => api.getMatchDetail(id),
  confirm: (id: string) => api.confirmMatch(id),
  rematchOne: (id: string) => api.rematchOne(id),
  /** 加入歌单时用：本地优先，未命中才走曲库搜索 */
  autoMatch: (track: Track) => api.autoMatch(track),
  batchRematch: (mode: 'unmatched' | 'lowConfidence') => api.batchRematch(mode),
  cancelBatchRematch: () => api.cancelBatchRematch(),
  onBatchProgress: (cb: (p: {
    total: number; done: number; updated: number; failed: number; status: string
  }) => void) => api.onBatchProgress(cb),
  clearMatchCache: () => api.clearMatchCache(),
  getMatchCacheSize: () => api.getMatchCacheSize(),
}

/** 备份 API：导出 / 预览 / 导入 / 回滚 */
export const backupApi = {
  defaults: () => api.backupDefaults(),
  export: (selection: BackupSelection) => api.exportBackup(selection),
  pickImport: () => api.prepareImport(),
  inspect: (filePath: string) => api.inspectBackup(filePath),
  apply: (
    files: Record<string, string>, selection: BackupSelection,
    strategy: ImportStrategy, manifest: BackupManifest,
  ) => api.applyImport(files, selection, strategy, manifest),
}

/** 窗口类 API：缓存封面 / 本地歌词窗口 / 全局快捷键监听等 */
export const windowApi = {
  getDataPath: () => api.getDataPath(),
  getDirStatus: () => api.getDirStatus(),
  getCacheDir: () => api.getCacheDir(),
  chooseCacheDir: () => api.chooseCacheDir(),
  restartApp: () => api.restartApp(),
  openLyricsWindow: () => api.openLyricsWindow(),
  closeLyricsWindow: () => api.closeLyricsWindow(),
  onLyricsData: (cb: (payload: any) => void) => api.onLyricsData(cb),
  onHotkeyAction: (cb: (action: 'playPause' | 'next' | 'prev' | 'volumeUp' | 'volumeDown') => void) =>
    api.onHotkeyAction(cb),
  setHotkeys: (hotkeys: AppHotkeys) => api.setHotkeys(hotkeys),
  getCacheStats: () => api.getCacheStats(),
  clearMediaCache: () => api.clearMediaCache(),
  getCachedCover: (url: string) => api.getCachedCover(url),
  getVersion: () => api.getVersion(),
}
