/**
 * 统一存储门面：主进程内部调用点不变，底层已拆成
 *   user-info.json  (Cookie / 用户信息 / WBI 密钥，Cookie 加密)
 *   bbsound.db      (playlists / music / song_cache / lyrics / play_history)
 *   queue.json      (播放队列快照：内存维护，退出落盘，启动恢复)
 *   settings.json   (应用设置 / 界面状态)
 * 渲染进程只能通过 IPC 访问这里，不直接接触 fs 或 SQLite。
 *
 * @file store.ts
 * @description 统一存储门面，把 user-info.json、bbsound.db、queue.json、settings.json 的读写聚合为 localStore 供主进程调用
 * @dependencies ../../bridge/types、./db、./settingsFile、./userInfo
 * @usedBy ipc.ts、bilibili/api.ts、bilibili/client.ts、bilibili/wbi.ts、data/backup.ts
 * @note 渲染进程不直接访问本文件，只能经 IPC；匹配结果写 match_* 时保持 B 站原始 title/artist/cover 不变
 */
import type {
  AppSettings, InfoSelectionInput, LyricData, MatchScoreInfo, MetaCandidate, Playlist, PlayRecord,
  Track, TrackMeta, UserInfo,
} from '../../bridge/types'
import {
  appendPlayHistory, applyInfoSelection, clearMeta, clearPlayHistory, clearPendingCandidate, confirmMatch,
  ensureSongCache, ensureTrackSnapshot, exportLyricRows, exportMusicRows, exportPlaylistRows, getDbPath,
  getLyricsCache, getMeta, getMetaOverrides, getMusicRow, getPlaylists, getRawMusic, importRows,
  isValidMatchSource, listLyrics, listPlayHistory, listRematchTargets, pickLyricsDetailed, replacePlayHistory,
  restoreSnapshot, saveMatchResult, savePendingCandidate, syncSongCache, setLyricsCache,
  setPlaylists, snapshotAll, updateMusicDuration,
} from './db'
import { settingsFileStore, type UiConfig } from './settingsFile'
import {
  parseCookie, serializeCookie, userInfoStore, type WbiKeys,
} from './userInfo'

interface StoreSchema {
  bilibiliCookie: Record<string, string>
  userInfo: UserInfo | null
  playlists: Playlist[]
  playRecords: PlayRecord[]
  settings: AppSettings
  wbiKeys: WbiKeys | null
  uiConfig: UiConfig
  trackMetaOverrides: Record<string, TrackMeta>
  lyricsCache: Record<string, LyricData>
}

/** 主进程统一存储门面，聚合各底层存储；内部调用点通过它访问，不直接碰 fs / SQLite */
export const localStore = {
    /**
     * 统一的按 key 读取门面：把各逻辑存储（Cookie / 用户 / 歌单 / 记录 / 设置 / meta 镜像等）
     * 映射到底层真实来源。key 与 StoreSchema 一一对应，编译期保证类型安全。
     */
  get<K extends keyof StoreSchema>(key: K): StoreSchema[K] {
    let value: unknown
    switch (key as string) {
      case 'bilibiliCookie': value = userInfoStore.getCookie(); break
      case 'userInfo': value = userInfoStore.getUserInfo(); break
      case 'wbiKeys': value = userInfoStore.getWbiKeys(); break
      case 'playlists': value = getPlaylists(); break
      case 'playRecords': value = listPlayHistory(); break
      case 'settings': value = settingsFileStore.getSettings(); break
      case 'uiConfig': value = settingsFileStore.getUiConfig(); break
      case 'trackMetaOverrides': value = getMetaOverrides(); break
      case 'lyricsCache': value = getLyricsCache(); break
      default: value = undefined
    }
    return value as StoreSchema[K]
  },
    /**
     * 统一的按 key 写入门面，与 get 对称：经此入口写入时仍走各存储自己的落库规则。
     * trackMetaOverrides 是只读展示镜像（从 music / song_cache 实时计算），不提供写入。
     */
  set<K extends keyof StoreSchema>(key: K, value: StoreSchema[K]): void {
    const v = value as unknown
    switch (key as string) {
      case 'bilibiliCookie': userInfoStore.setCookie(v as Record<string, string>); break
      case 'userInfo': userInfoStore.setUserInfo(v as UserInfo | null); break
      case 'wbiKeys': userInfoStore.setWbiKeys(v as WbiKeys | null); break
      case 'playlists': setPlaylists(v as Playlist[]); break
      case 'playRecords': replacePlayHistory(v as PlayRecord[]); break
      case 'settings': settingsFileStore.setSettings(v as AppSettings); break
      case 'uiConfig': settingsFileStore.setUiConfig(v as UiConfig); break
      case 'lyricsCache': setLyricsCache(v as Record<string, LyricData>); break
      default: break
    }
  },
  getCookie(): Record<string, string> {
    return userInfoStore.getCookie()
  },
  setCookie(cookie: Record<string, string>): void {
    userInfoStore.setCookie(cookie)
  },
    /** 退出登录：清空 Cookie 与用户信息（不触碰歌单 / 数据库） */
  clearCookie(): void {
    userInfoStore.clearCookie()
  },
    /** 把 Cookie 字典序列化为可直接放进请求头的字符串 */
  getCookieString(): string {
    return serializeCookie(userInfoStore.getCookie())
  },
  getSettings(): AppSettings {
    return settingsFileStore.getSettings()
  },
  setSettings(settings: AppSettings): void {
    settingsFileStore.setSettings(settings)
  },
  getPlaylists(): Playlist[] {
    return getPlaylists()
  },
  setPlaylists(playlists: Playlist[]): void {
    setPlaylists(playlists)
  },
  /** 曲目入歌单/入队列时确保全局展示快照存在（已存在则复用） */
  ensureSongCache(musicId: string): void {
    ensureSongCache(musicId)
  },
    /** 曲目入歌单/入队列时只填 music 表；song_cache 快照由 SongCacheService 负责建立 */
  ensureTrackSnapshot(track: Track): void {
    ensureTrackSnapshot(track)
  },
  getRecords(): PlayRecord[] {
    return listPlayHistory()
  },
  addRecord(record: PlayRecord): void {
    appendPlayHistory(record)
  },
  clearRecords(): void {
    clearPlayHistory()
  },
  getWbiKeys(): WbiKeys | null {
    return userInfoStore.getWbiKeys()
  },
  setWbiKeys(keys: WbiKeys | null): void {
    userInfoStore.setWbiKeys(keys)
  },
  getPath(): string {
    return getDbPath()
  },
  /** 歌词按新优先级选取，带来源与置信度 */
  pickLyricsDetailed(musicId: string) {
    return pickLyricsDetailed(musicId)
  },
    /** 列出该曲目在 lyrics 表里的全部歌词槽位（B 站字幕 + 平台歌词） */
  listLyrics(musicId: string) {
    return listLyrics(musicId)
  },
  /** 信息选择：曲库候选写 match_*，手写名字写 used_*，来源写来源列 */
  applyInfoSelection(musicId: string, input: InfoSelectionInput) {
    applyInfoSelection(musicId, input)
  },
    /** 清除匹配结果：同时清 match_* 与 song_cache 展示名的匹配来源，保留 B 站原始信息 */
  clearMeta(musicId: string): void {
    clearMeta(musicId)
  },
    /** 读取未经 musicView 映射的原始 music 行，供匹配详情 / 排障使用 */
  getRawMusic(musicId: string) {
    return getRawMusic(musicId)
  },
  /** 匹配信息详情 / 确认 / 单曲重匹配 */
  getMusicRow(musicId: string) {
    return getMusicRow(musicId)
  },
    /** 把待确认候选（status=1）转为人工确认（status=3）并清除候选缓存 */
  confirmMatch(musicId: string) {
    confirmMatch(musicId)
  },
  /** 本地已有匹配结果时直接取用，不再走网络搜索 */
  getMeta(musicId: string): TrackMeta | undefined {
    return getMeta(musicId)
  },
  isValidMatchSource(source: unknown): boolean {
    return isValidMatchSource(source)
  },
  /** 自动匹配结果落库到 match_*，原始 title/artist/cover 保持不变 */
  saveMatchResult(musicId: string, meta: MetaCandidate, track?: Track, scoreInfo?: MatchScoreInfo) {
    saveMatchResult(musicId, meta, false, track, scoreInfo)
    clearPendingCandidate(musicId)
  },
  /** 修正历史上误写成合集总时长的单曲时长 */
  fixDuration(musicId: string, duration: number) {
    updateMusicDuration(musicId, duration)
  },
  /** 中 / 低置信结果只存候选，不直接生效 */
  savePendingCandidate(musicId: string, candidate: MetaCandidate) {
    savePendingCandidate(musicId, candidate)
  },
    /** 批量重匹配的目标筛选：unmatched 未匹配 / lowConfidence 低置信 */
  listRematchTargets(mode: 'unmatched' | 'lowConfidence') {
    return listRematchTargets(mode)
  },
  /** 备份 */
  exportPlaylistRows: () => exportPlaylistRows(),
  exportMusicRows: () => exportMusicRows(),
  exportLyricRows: () => exportLyricRows(),
  importRows: (data: Parameters<typeof importRows>[0]) => importRows(data),
  snapshotAll: () => snapshotAll(),
  restoreSnapshot: (snap: ReturnType<typeof snapshotAll>) => restoreSnapshot(snap),
}

export { parseCookie, serializeCookie }
