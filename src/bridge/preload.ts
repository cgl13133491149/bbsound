/**
 * @file preload.ts
 * @description Preload 脚本：通过 contextBridge 暴露安全的 API 给渲染进程；渲染进程无法直接访问 Node/Electron，所有能力经此白名单转发（含 bili() / qq() / onQQImportProgress() 等）。
 * @dependencies electron（contextBridge / ipcRenderer）, ./types（IpcResult / IPC_CHANNELS 及各请求 / 响应类型）
 * @usedBy 渲染进程全局 window.electronAPI（经 bridge/ipcClient.ts 封装后由 App.tsx、store.ts、player/useAudio.ts、各视图与组件调用）；ElectronAPI 类型由 global.d.ts 引用
 * @note invoke() 统一解包 IpcResult，并把失败转为带 code / type 的 Error；新增能力须在此登记白名单并由主进程 ipc.ts 注册对应通道。
 */
import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppHotkeys, BackupManifest, BackupSelection, CacheStats, DirStatus, IpcResult,
  ImportReport, ImportStrategy, InfoSelectionInput, LyricData, MatchConfigFile, MatchDetail, PlayRecord,
  QueueSnapshot, QQImportProgress, TrackMeta,
} from './types'
import { IPC_CHANNELS } from './types'

/** 统一解包 IPC 响应 */
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<T>
  if (!result.ok) {
    const err = new Error(result.error?.message ?? '操作失败') as Error & { code?: number; type?: string }
    err.code = result.error?.code
    err.type = result.error?.type
    throw err
  }
  return result.data as T
}

/** 暴露给渲染进程的安全 API 白名单；渲染层只能调用这里登记的方法 */
const api = {
  /** 调用 B 站服务 */
  bili<T = any>(action: string, ...args: unknown[]): Promise<T> {
    return invoke<T>(IPC_CHANNELS.BILI_REQUEST, action, ...args)
  },
  /** QQ 音乐歌单导入 */
  qq<T = any>(action: string, ...args: unknown[]): Promise<T> {
    return invoke<T>(IPC_CHANNELS.QQ_REQUEST, action, ...args)
  },
  /** QQ 音乐歌单导入进度 */
  onQQImportProgress(callback: (progress: QQImportProgress) => void): () => void {
    const handler = (_event: unknown, progress: QQImportProgress) => callback(progress)
    ipcRenderer.on(IPC_CHANNELS.QQ_IMPORT_PROGRESS, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.QQ_IMPORT_PROGRESS, handler)
  },
  /** 匹配歌词 */
  getLyrics(title: string, artist: string, lockMeta?: boolean): Promise<any> {
    return invoke(IPC_CHANNELS.GET_LYRICS, title, artist, lockMeta)
  },
  searchLyrics(keyword: string): Promise<any> {
    return invoke(IPC_CHANNELS.SEARCH_LYRICS, keyword)
  },
  getLyricById(id: number): Promise<any> {
    return invoke('lyrics:getById', id)
  },
  /** 存储读写 */
  storeGet<T = any>(key: string): Promise<T> {
    return invoke(IPC_CHANNELS.STORE_GET, key)
  },
  storeSet(key: string, value: unknown): Promise<void> {
    return invoke(IPC_CHANNELS.STORE_SET, key, value)
  },
  saveSettings(settings: any): Promise<any> {
    return invoke('settings:save', settings)
  },
  /** 局部合并界面状态（单曲歌词偏移等），不覆盖其它字段 */
  mergeUiConfig(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return invoke('uiConfig:merge', patch)
  },
  /** B 站字幕入 lyrics 表 */
  saveBiliLyrics(trackId: string, data: unknown): Promise<void> {
    return invoke(IPC_CHANNELS.SAVE_BILI_LYRICS, trackId, data)
  },
  /** 播放阶段补抓 B 站字幕：bl_* 为 None 时抓一次，返回歌词供展示（无字幕 / 失败返回 null） */
  ensureBiliSubtitles(trackId: string, bvid: string, cid: number): Promise<LyricData | null> {
    return invoke(IPC_CHANNELS.ENSURE_BILI_SUBTITLES, trackId, bvid, cid)
  },
  saveSearchLyrics(
    trackId: string, data: unknown, confidence?: number,
    source?: string, songId?: string, sourceUrl?: string,
  ): Promise<void> {
    return invoke('lyrics:saveSearch', trackId, data, confidence, source, songId, sourceUrl)
  },
  /** 列出该曲目歌词库里已有的来源（信息选择里置灰没有歌词的选项） */
  listLyrics(trackId: string): Promise<{ source: string; confidence: number; isManual: boolean; disabled: boolean; updatedAt: number }[]> {
    return invoke(IPC_CHANNELS.LIST_LYRICS, trackId)
  },
  /** 取歌词库里该来源的歌词（信息选择里复用已入库歌词） */
  getLyricsBySource(trackId: string, source: string): Promise<{ lyric: any; songId: string; sourceUrl: string } | null> {
    return invoke('lyrics:getBySource', trackId, source)
  },
  /** 读库里当前生效歌词（信息选择核对用，不联网） */
  getActiveLyrics(trackId: string): Promise<{ lyric: LyricData; source: string; confidence: number; sourceUrl: string } | null> {
    return invoke(IPC_CHANNELS.GET_ACTIVE_LYRICS, trackId)
  },
  /** 信息选择里明确选中的歌词源：其余候选禁用 */
  selectLyricsSource(trackId: string, source: string): Promise<void> {
    return invoke('lyrics:select', trackId, source)
  },
  /** 清空某曲目的全部歌词候选 */
  clearLyrics(trackId: string): Promise<void> {
    return invoke(IPC_CHANNELS.CLEAR_LYRICS, trackId)
  },
  /** 播放流水追加写 */
  addPlayRecord(record: PlayRecord): Promise<void> {
    return invoke(IPC_CHANNELS.ADD_PLAY_RECORD, record)
  },
  /** 曲目入歌单/队列时确保展示快照（music + 字幕 + song_cache），返回 song_cache 生效展示信息 */
  ensureTrackCache(track: unknown): Promise<TrackMeta | null> {
    return invoke<TrackMeta | null>(IPC_CHANNELS.CACHE_ENSURE_TRACK, track)
  },
  /** 队列变更 → 更新主进程内存镜像（退出时才落盘） */
  saveQueueSnapshot(snapshot: QueueSnapshot): Promise<void> {
    return invoke(IPC_CHANNELS.QUEUE_SNAPSHOT, snapshot)
  },
  /** 启动恢复：读取 queue.json 队列快照 */
  loadQueueSnapshot(): Promise<QueueSnapshot | null> {
    return invoke(IPC_CHANNELS.QUEUE_RESTORE)
  },
  /** 匹配清洗配置 */
  listMatchConfigFiles(): Promise<MatchConfigFile[]> {
    return invoke(IPC_CHANNELS.MATCH_CONFIG_LIST)
  },
  saveMatchConfig(name: string, content: string): Promise<void> {
    return invoke(IPC_CHANNELS.MATCH_CONFIG_SAVE, name, content)
  },
  getMatchConfig(): Promise<{ noise: any; priority: any; artists: any }> {
    return invoke('matchConfig:get')
  },
  saveMatchConfigStructured(kind: 'noise' | 'priority' | 'artists', value: unknown): Promise<any> {
    return invoke('matchConfig:saveStructured', kind, value)
  },
  resetMatchConfig(kind?: 'noise' | 'priority' | 'artists'): Promise<any> {
    return invoke(IPC_CHANNELS.MATCH_CONFIG_RESET, kind)
  },
  /** 信息选择：候选写 match_*，手写名字写 used_*，来源写来源列 */
  applyInfoSelection(musicId: string, input: InfoSelectionInput): Promise<void> {
    return invoke(IPC_CHANNELS.META_EDIT, musicId, input)
  },
  clearMeta(musicId: string): Promise<void> {
    return invoke(IPC_CHANNELS.META_CLEAR, musicId)
  },
  getMeta(musicId: string): Promise<TrackMeta | null> {
    return invoke(IPC_CHANNELS.META_GET, musicId)
  },
  /** 匹配信息详情 / 确认 / 单曲强制重新匹配 */
  getMatchDetail(musicId: string): Promise<MatchDetail | null> {
    return invoke(IPC_CHANNELS.META_DETAIL, musicId)
  },
  confirmMatch(musicId: string): Promise<MatchDetail | null> {
    return invoke(IPC_CHANNELS.META_CONFIRM, musicId)
  },
  rematchOne(musicId: string): Promise<{ updated: boolean; detail: MatchDetail | null }> {
    return invoke(IPC_CHANNELS.META_REMATCH_ONE, musicId)
  },
  autoMatch(track: unknown): Promise<{
    /** 主进程补齐真实 cid 后的归一化 id，渲染层用它写 metaOverrides 的 key */
    id: string
    meta: TrackMeta | null
    fromLocal: boolean
    status?: string
    confidence?: number
    candidate?: unknown
  }> {
    return invoke(IPC_CHANNELS.META_AUTO, track)
  },
  /** 批量重新匹配：未匹配 / 低置信候选 */
  batchRematch(mode: 'unmatched' | 'lowConfidence'): Promise<{
    total: number; done: number; updated: number; failed: number; cancelled: boolean
  }> {
    return invoke('meta:batchRematch', mode)
  },
  cancelBatchRematch(): Promise<void> {
    return invoke('meta:batchCancel')
  },
  onBatchProgress(callback: (p: {
    total: number; done: number; updated: number; failed: number; status: string
  }) => void): () => void {
    const handler = (_event: unknown, payload: {
      total: number; done: number; updated: number; failed: number; status: string
    }) => callback(payload)
    ipcRenderer.on('meta:batchProgress', handler)
    return () => ipcRenderer.removeListener('meta:batchProgress', handler)
  },
  clearMatchCache(): Promise<number> {
    return invoke('meta:clearCache')
  },
  getMatchCacheSize(): Promise<number> {
    return invoke('meta:cacheSize')
  },
  /** 媒体缓存 */
  getCacheStats(): Promise<CacheStats> {
    return invoke(IPC_CHANNELS.CACHE_STATS)
  },
  clearMediaCache(): Promise<CacheStats> {
    return invoke(IPC_CHANNELS.CACHE_CLEAR)
  },
  getCachedCover(url: string): Promise<string | null> {
    return invoke(IPC_CHANNELS.CACHE_COVER, url)
  },
  /** 系统明暗主题（Electron nativeTheme） */
  isSystemDark(): Promise<boolean> {
    return invoke('theme:isDark')
  },
  onSystemThemeChange(callback: (isDark: boolean) => void): () => void {
    const handler = (_event: unknown, isDark: boolean) => callback(isDark)
    ipcRenderer.on('theme:updated', handler)
    return () => ipcRenderer.removeListener('theme:updated', handler)
  },
  /** 全局快捷键 */
  setHotkeys(hotkeys: AppHotkeys): Promise<string[]> {
    return invoke(IPC_CHANNELS.HOTKEY_SET, hotkeys)
  },
  onHotkeyAction(callback: (action: keyof NonNullable<AppHotkeys>) => void): () => void {
    const handler = (_event: unknown, action: keyof NonNullable<AppHotkeys>) => callback(action)
    ipcRenderer.on('hotkey:action', handler)
    return () => ipcRenderer.removeListener('hotkey:action', handler)
  },
  /** 备份 */
  exportBackup(selection: BackupSelection): Promise<string | null> {
    return invoke(IPC_CHANNELS.BACKUP_EXPORT, selection)
  },
  prepareImport(): Promise<{ filePath: string; manifest: BackupManifest; files: Record<string, string> } | null> {
    return invoke('backup:prepareImport')
  },
  inspectBackup(filePath: string): Promise<{ manifest: BackupManifest; files: Record<string, string> }> {
    return invoke(IPC_CHANNELS.BACKUP_INSPECT, filePath)
  },
  applyImport(
    files: Record<string, string>, selection: BackupSelection,
    strategy: ImportStrategy, manifest: BackupManifest,
  ): Promise<ImportReport> {
    return invoke(IPC_CHANNELS.BACKUP_IMPORT, files, selection, strategy, manifest)
  },
  backupDefaults(): Promise<BackupSelection> {
    return invoke('backup:selectionDefaults')
  },
  /** 桌面歌词窗口 */
  openLyricsWindow(): Promise<void> {
    return invoke(IPC_CHANNELS.OPEN_LYRICS_WINDOW)
  },
  closeLyricsWindow(): Promise<void> {
    return invoke(IPC_CHANNELS.CLOSE_LYRICS_WINDOW)
  },
  onLyricsData(callback: (payload: unknown) => void): () => void {
    const handler = (_event: unknown, payload: unknown) => callback(payload)
    ipcRenderer.on('lyrics:data', handler)
    return () => ipcRenderer.removeListener('lyrics:data', handler)
  },
  /** 主窗口监听"请求推送歌词"事件（歌词窗口刚打开时触发） */
  onRequestLyricsPush(callback: () => void): () => void {
    const handler = () => callback()
    ipcRenderer.on('lyrics:requestPush', handler)
    return () => ipcRenderer.removeListener('lyrics:requestPush', handler)
  },
  /** 主窗口向桌面歌词窗口推送歌词数据 */
  ipcSendLyrics(payload: unknown): void {
    ipcRenderer.send(IPC_CHANNELS.UPDATE_LYRICS, payload)
  },
  /** 设置原生窗口标题（任务栏 / 系统状态显示「歌名 - 歌手」） */
  setWindowTitle(title: string): void {
    ipcRenderer.send(IPC_CHANNELS.SET_TITLE_BAR, title)
  },
  /** 窗口控制 */
  minimize(): void {
    ipcRenderer.send('window:minimize')
  },
  maximize(): void {
    ipcRenderer.send('window:maximize')
  },
  close(): void {
    ipcRenderer.send('window:close')
  },
  /** 应用信息 */
  getVersion(): Promise<string> {
    return invoke(IPC_CHANNELS.APP_VERSION)
  },
  getStorePath(): Promise<string> {
    return invoke('app:getStorePath')
  },
  getDataPath(): Promise<string> {
    return invoke(IPC_CHANNELS.GET_DATA_PATH)
  },
  getDirStatus(): Promise<DirStatus> {
    return invoke(IPC_CHANNELS.GET_DIR_STATUS)
  },
  getCacheDir(): Promise<string> { return invoke(IPC_CHANNELS.GET_CACHE_DIR) },
  chooseCacheDir(): Promise<string | null> { return invoke(IPC_CHANNELS.CHOOSE_CACHE_DIR) },
  restartApp(): Promise<void> { return invoke(IPC_CHANNELS.RESTART_APP) },
}

contextBridge.exposeInMainWorld('electronAPI', api)

/** 由 api 对象反推出的类型，global.d.ts 用它扩展 Window.electronAPI */
export type ElectronAPI = typeof api
