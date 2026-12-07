/**
 * IPC 控制器
 * 只做参数校验、调用服务、格式化响应，不承载业务逻辑
 *
 * @file ipc.ts
 * @description 注册全部 ipcMain.handle/on 通道，只做参数校验与分发，业务统一交给 SongService / LyricsService / PlaylistService / QueueService / PlayHistoryService
 * @dependencies electron、node:fs、../bridge/types、./bilibili/api、./qqmusic/api、./bilibili/lyrics、./data/matchEngine、./data/zip、./data/matchConfig、./data/backup、./system/errors、./system/logger、./data/store、./data/services/*、./utils/cacheDir、./system/hotkeys、./system/proxy、./system/mediaCache
 * @usedBy 主进程入口 index.ts 调用 registerIpcHandlers 注册；渲染层经 preload 暴露的 IPC 通道调用
 * @note 不直接执行 SQL，不重复实现业务逻辑；streamCache 只缓存音源地址，磁盘缓存由 mediaCache 负责；QQ 导入进度经 QQ_IMPORT_PROGRESS 回推
 */
import { BrowserWindow, ipcMain, nativeTheme } from 'electron'
import { readFileSync } from 'node:fs'
import type {
  AppHotkeys, AppSettings, BackupManifest, BackupSelection, IpcResult, ImportReport,
  ImportStrategy, InfoSelectionInput, Playlist, PlayRecord, QueueSnapshot, Track,
} from '../bridge/types'
import { IPC_CHANNELS } from '../bridge/types'
import * as bili from './bilibili/api'
import {
  cancelQQImport, importQQPlaylist, parseQQPlaylistInput, resolveQQVideo, searchQQVideos,
} from './qqmusic/api'
import {
  getLyricById, getLyricsByCandidate, matchLyrics, searchLyrics, searchTrackMeta,
} from './bilibili/lyrics'
import { readZip } from './data/zip'
import { extractSongInfoDetailed } from './data/matchEngine'
import {
  getMatchConfigStructured, listMatchConfigFiles, resetMatchConfig,
  saveMatchConfig, saveMatchConfigStructured,
} from './data/matchConfig'
import {
  applyImport, defaultSelection, exportBackup, inspectBackup, prepareImport,
} from './data/backup'
import { normalizeError } from './system/errors'
import { logger } from './system/logger'
import { localStore } from './data/store'
import { songService } from './data/services/songService'
import { lyricsService } from './data/services/lyricsService'
import { playlistService } from './data/services/playlistService'
import { queueService } from './data/services/queueService'
import { playHistoryService } from './data/services/playHistoryService'
import {
  chooseCacheDir, getAppDataDir, getCacheDir, getDirStatus, restartApp,
} from './utils/cacheDir'
import { registerHotkeys } from './system/hotkeys'
import { applyProxySettings } from './system/proxy'
import {
  cacheAudioFromUrl, clearMediaCache, getAudioCacheUrl, getCacheStats, getCachedCover,
} from './system/mediaCache'
/** 音频流地址缓存：bvid:cid:quality -> stream（磁盘缓存由 mediaCache 负责） */
const streamCache = new Map<string, { stream: Awaited<ReturnType<typeof bili.getAudioStream>> }>()
/** 媒体缓存 key 与 streamCache key 保持一致，便于按音质区分 */
function audioCacheKey(bvid: string, cid: number, quality?: number): string {
  return `${bvid}:${cid}:${quality ?? 'default'}`
}

/** 包装成功响应：统一 ok:true 并带上 data */
function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

/**
 * 包装失败响应：先经 normalizeError 把任意异常规范化为安全的 IpcResult.error
 * （不暴露堆栈），同时记一条 error 日志便于追踪。
 */
function fail(error: unknown): IpcResult<never> {
  const normalized = normalizeError(error)
  logger.error('ipc error', { type: normalized.type, message: normalized.message })
  return {
    ok: false,
    error: normalized.toJSON(),
  }
}

/** 将 action 分发到对应的 B 站服务 */
async function dispatchBili(action: string, args: unknown[]): Promise<unknown> {
  switch (action) {
    case 'searchVideos':
      return bili.searchVideos(args[0] as string, (args[1] as number) ?? 1)
    case 'getVideoDetails':
      return bili.getVideoDetails(args[0] as string)
    case 'getPageList':
      return bili.getPageList(args[0] as string)
    case 'getAudioStream': {
      const bvid = args[0] as string
      const cid = args[1] as number
      const quality = (args[2] as number) ?? undefined
      const key = audioCacheKey(bvid, cid, quality)
      const cached = streamCache.get(key)
      // 磁盘缓存命中：离线也能播，不必等 B 站刷新签名地址
      const localUrl = getAudioCacheUrl(key)
      if (localUrl) {
        if (cached) return { ...cached.stream, url: localUrl, expiresAt: Date.now() + 86400_000 }
        return {
          url: localUrl, quality: quality ?? 30280, type: 'dash' as const,
          expiresAt: Date.now() + 86400_000,
        }
      }
      if (cached && cached.stream.expiresAt > Date.now()) return cached.stream
      const stream = await bili.getAudioStream(bvid, cid, quality)
      streamCache.set(key, { stream })
      // 首次播放后台落盘，不阻塞播放
      void cacheAudioFromUrl(key, stream.url)
      return stream
    }
    case 'getSubtitles':
      return bili.getSubtitles(args[0] as string, args[1] as number)
    case 'getChapters':
      return bili.getChapters(args[0] as string, args[1] as number)
    case 'getFavoritePlaylists':
      return bili.getFavoritePlaylists(args[0] as number)
    case 'getFavoriteContents':
      return bili.getFavoriteContents(args[0] as number, (args[1] as number) ?? 1)
    case 'getCollections':
      return bili.getCollections(args[0] as number, (args[1] as number) ?? 1)
    case 'getCollectionContents':
      return bili.getCollectionContents(args[0] as number)
    case 'getWatchLater':
      return bili.getWatchLater()
    case 'getFollowingVideos':
      return bili.getFollowingVideos((args[0] as number) ?? 1)
    case 'getUserVideos':
      return bili.getUserVideos(args[0] as number, (args[1] as number) ?? 1)
    case 'getHotSearches':
      return bili.getHotSearches()
    case 'getSearchSuggestions':
      return bili.getSearchSuggestions(args[0] as string)
    case 'searchTrackMeta':
      return searchTrackMeta(args[0] as string)
    case 'smartRecognize': {
      const parsed = extractSongInfoDetailed(args[0] as string)
      const info = { title: parsed.title, artist: parsed.artist }
      const keyword = `${info.title} ${info.artist}`.trim()
      const candidates = keyword ? await searchTrackMeta(keyword) : []
      return { ...info, candidates }
    }
    case 'getLyricByCandidate': {
      const c = args[0] as Parameters<typeof getLyricsByCandidate>[0]
      const data = await getLyricsByCandidate(c)
      if (!data) throw new Error('该曲库暂不提供歌词，请换一个来源或手动填写歌名')
      return { ...data, title: c.title, artist: c.artist, cover: c.cover }
    }
    case 'getUserInfo':
      return bili.getUserInfo()
    case 'getLoginStatus':
      return bili.getLoginStatus()
    case 'getLoginQrcode':
      return bili.getLoginQrcode()
    case 'pollLoginQrcode':
      return bili.pollLoginQrcode(args[0] as string)
    case 'loginWithCookie':
      return bili.loginWithCookie(args[0] as string)
    case 'getSmsCaptcha':
      return bili.getSmsCaptcha()
    case 'checkGeetestAvailable':
      return bili.checkGeetestAvailable(args[0] as string)
    case 'getWebLoginKey':
      return bili.getWebLoginKey()
    case 'loginWithPassword':
      return bili.loginWithPassword(
        args[0] as string,
        args[1] as string,
        args[2] as Parameters<typeof bili.loginWithPassword>[2],
        args[3] as Parameters<typeof bili.loginWithPassword>[3],
        args[4] as Parameters<typeof bili.loginWithPassword>[4],
      )
    case 'sendSmsCode':
      return bili.sendSmsCode(
        args[0] as string,
        args[1] as Parameters<typeof bili.sendSmsCode>[1],
        args[2] as Parameters<typeof bili.sendSmsCode>[2],
      )
    case 'loginWithSms':
      return bili.loginWithSms(args[0] as string, args[1] as string, args[2] as string)
    case 'logout':
      return bili.logout().then(() => null)
    case 'getComments':
      return bili.getComments(args[0] as number, (args[1] as number) ?? 1)
    case 'favoriteVideo':
      return bili.favoriteVideo(
        args[0] as number,
        args[1] as string,
        args[2] as boolean,
      )
    case 'testCdnNodes':
      return bili.testCdnNodes()
    case 'resolveVideoLink':
      return bili.resolveVideoLink(args[0] as string)
    case 'resolveImportLink':
      return bili.resolveImportLink(args[0] as string)
    default:
      throw new Error(`未知的 B 站请求: ${action}`)
  }
}

/**
 * 注册全部 ipcMain 通道：只做参数校验 / 调用服务 / 格式化响应，业务逻辑不在此实现。
 * handlers 注入主窗口获取函数与退出回调，避免 ipc.ts 直接持有窗口引用。
 */
export function registerIpcHandlers(handlers: {
  getMainWindow: () => Electron.BrowserWindow | null
  openLyricsWindow: () => void
  closeLyricsWindow: () => void
  updateLyrics: (payload: unknown) => void
  getVersion: () => string
}): void {
  // 系统明暗主题：用 nativeTheme 判断，比渲染进程的 matchMedia 更可靠
  // 强制回到 system，避免任何历史设置把原生主题固定成浅色 / 深色
  nativeTheme.themeSource = 'system'
  ipcMain.handle('theme:isDark', async () => ok(nativeTheme.shouldUseDarkColors))
  nativeTheme.on('updated', () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.webContents.isDestroyed()) {
        win.webContents.send('theme:updated', nativeTheme.shouldUseDarkColors)
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.BILI_REQUEST, async (_event, action: string, ...args: unknown[]) => {
    try {
      return ok(await dispatchBili(action, args))
    } catch (error) {
      return fail(error)
    }
  })

  /** QQ 音乐歌单导入：长任务通过独立进度通道回推渲染层 */
  ipcMain.handle(IPC_CHANNELS.QQ_REQUEST, async (event, action: string, ...args: unknown[]) => {
    try {
      if (action === 'parsePlaylistInput') {
        return ok(parseQQPlaylistInput(args[0] as string))
      }
      if (action === 'importPlaylist') {
        return ok(await importQQPlaylist(args[0] as string, (progress) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.QQ_IMPORT_PROGRESS, progress)
          }
        }))
      }
      if (action === 'cancelImport') {
        cancelQQImport()
        return ok(null)
      }
      if (action === 'searchVideos') {
        return ok(await searchQQVideos(args[0] as string))
      }
      if (action === 'resolveVideo') {
        return ok(await resolveQQVideo(args[0] as any, args[1] as number))
      }
      throw new Error(`未知的 QQ 音乐请求: ${action}`)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.GET_LYRICS, async (_event, title: string, artist: string, lockMeta = false) => {
    try {
      return ok(await matchLyrics(title, artist, Boolean(lockMeta)))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.SEARCH_LYRICS, async (_event, keyword: string) => {
    try {
      return ok(await searchLyrics(keyword))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle('lyrics:getById', async (_event, id: number) => {
    try {
      return ok(await getLyricById(id))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.STORE_GET, async (_event, key: string) => {
    try {
      if (key === 'playRecords') return ok(playHistoryService.list())
      return ok(localStore.get(key as keyof typeof localStore extends never ? never : any))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.STORE_SET, async (_event, key: string, value: unknown) => {
    try {
      if (key === 'playlists') {
        // 收藏/订阅条目可能缺 cid（id=bvid:0）：落库前先补齐真实 id/cid，
        // 并把 music / lyrics / song_cache 一起写好，避免所有曲挤进 cid=0 或歌单丢失
        const incoming = value as Playlist[]
        const ready = await Promise.all((incoming ?? []).map(async (pl) => ({
          ...pl,
          tracks: await songService.prepareTracks(pl.tracks ?? []),
        })))
        playlistService.replace(ready)
      } else if (key === 'playRecords') {
        playHistoryService.replace(value as PlayRecord[])
      } else {
        ;(localStore as any).set(key, value)
      }
      if (key === 'settings') {
        const s = value as AppSettings
        registerHotkeys(s?.hotkeysEnabled === false ? {} : s?.hotkeys)
        applyProxySettings()
      }
      return ok(null)
    } catch (error) {
      return fail(error)
    }
  })

  /** 队列变更：只更新主进程内存镜像，退出时才写 queue.json */
  ipcMain.handle(IPC_CHANNELS.QUEUE_SNAPSHOT, async (_event, snapshot: QueueSnapshot) => {
    try {
      queueService.snapshot(snapshot)
      return ok(null)
    } catch (error) {
      return fail(error)
    }
  })

  /** 启动恢复：读取 queue.json 的队列快照；不自动播放由渲染层保证 */
  ipcMain.handle(IPC_CHANNELS.QUEUE_RESTORE, async () => {
    try {
      return ok(queueService.restore())
    } catch (error) {
      return fail(error)
    }
  })

  /** 曲目入歌单/入队列统一入口：music + song_cache + lyrics 空槽 + 自动匹配调度 */
  ipcMain.handle(IPC_CHANNELS.CACHE_ENSURE_TRACK, async (_event, track: Track) => {
    try {
      const ready = await songService.ensureSong(track)
      // 匹配过的曲目优先用 song_cache 的生效展示信息（used_* > match_* > bl_*）；
      // 渲染层据此更新 metaOverrides，避免队列/歌单退回显示 B 站原始标题
      return ok(songService.getMeta(ready.id) ?? null)
    } catch (error) {
      return fail(error)
    }
  })

  /** 界面状态局部合并：避免单曲歌词偏移写回时覆盖 visibleGroups / lastPlaylistId */
  ipcMain.handle('uiConfig:merge', async (_event, patch: Record<string, unknown>) => {
    try {
      const current = (localStore.get('uiConfig' as any) ?? {}) as Record<string, unknown>
      const merged = { ...current, ...(patch ?? {}) }
      ;(localStore as any).set('uiConfig', merged)
      return ok(merged)
    } catch (error) { return fail(error) }
  })

  // 设置保存：写入后回读最终配置返回，渲染层用返回值更新 state，避免「选中即回弹」
  ipcMain.handle('settings:save', async (_event, settings: AppSettings) => {
    try {
      localStore.setSettings(settings)
      registerHotkeys(settings.hotkeysEnabled === false ? {} : settings.hotkeys)
      applyProxySettings()
      return ok(localStore.getSettings())
    } catch (error) {
      return fail(error)
    }
  })

  // B 站字幕写入 lyrics 表（source=bilibili_subtitle）
  ipcMain.handle(IPC_CHANNELS.SAVE_BILI_LYRICS, async (_event, trackId: string, data: unknown) => {
    try {
      lyricsService.saveBili(trackId, data as any)
      return ok(null)
    } catch (error) {
      return fail(error)
    }
  })

  // 播放阶段补抓 B 站字幕：库里 bl_* 是 None 时才抓，抓到只写 bl_* 槽并返回歌词供本次播放展示
  ipcMain.handle(IPC_CHANNELS.ENSURE_BILI_SUBTITLES, async (
    _event, trackId: string, bvid: string, cid: number,
  ) => {
    try {
      return ok(await lyricsService.ensureBiliSubtitlesForPlayback({ id: trackId, bvid, cid }))
    } catch (error) { return fail(error) }
  })

  // 曲库搜索到的歌词写入 lyrics 表（source=search，带置信度）
  ipcMain.handle('lyrics:saveSearch', async (
    _event, trackId: string, data: unknown, confidence?: number,
    source?: string, songId?: string, sourceUrl?: string,
  ) => {
    try {
      lyricsService.saveSource(trackId, data as any, {
        source: source || 'search', confidence: confidence ?? 0.9,
        songId: songId ?? '', sourceUrl: sourceUrl ?? '',
      })
      return ok(null)
    } catch (error) { return fail(error) }
  })

  // 信息选择面板：列出该曲目歌词库里已有的来源，用于置灰没有歌词的选项
  ipcMain.handle(IPC_CHANNELS.LIST_LYRICS, async (_event, trackId: string) => {
    try { return ok(lyricsService.list(trackId)) } catch (error) { return fail(error) }
  })

  // 信息选择面板：直接取歌词库里该来源的歌词，避免重复搜索覆盖用户选中的版本
  ipcMain.handle('lyrics:getBySource', async (_event, trackId: string, source: string) => {
    try { return ok(lyricsService.getBySource(trackId, source) ?? null) }
    catch (error) { return fail(error) }
  })

  // 读库里 priority 指定的生效歌词：信息选择弹窗据此核对，不触发任何网络搜索
  ipcMain.handle(IPC_CHANNELS.GET_ACTIVE_LYRICS, async (_event, trackId: string) => {
    try { return ok(lyricsService.getActive(trackId) ?? null) }
    catch (error) { return fail(error) }
  })

  // 信息选择里明确选中的歌词源：其余候选禁用
  ipcMain.handle('lyrics:select', async (_event, trackId: string, source: string) => {
    try { lyricsService.select(trackId, source); return ok(null) }
    catch (error) { return fail(error) }
  })

  // 信息选择里歌词选 None / 清空：统一由 LyricsService 处理
  ipcMain.handle(IPC_CHANNELS.CLEAR_LYRICS, async (_event, trackId: string) => {
    try { lyricsService.clear(trackId); return ok(null) }
    catch (error) { return fail(error) }
  })

  // 播放流水追加写：统一由 PlayHistoryService 做有效播放去重
  ipcMain.handle(IPC_CHANNELS.ADD_PLAY_RECORD, async (_event, record: PlayRecord) => {
    try {
      playHistoryService.add(record)
      return ok(null)
    } catch (error) {
      return fail(error)
    }
  })

  // 匹配清洗配置：设置页编辑三个 JSON，保存后立即重载
  ipcMain.handle(IPC_CHANNELS.MATCH_CONFIG_LIST, async () => ok(listMatchConfigFiles()))
  ipcMain.handle(IPC_CHANNELS.MATCH_CONFIG_SAVE, async (_event, name: string, content: string) => {
    try {
      saveMatchConfig(name, content)
      songService.refreshCleaning()
      return ok(null)
    } catch (error) {
      return fail(error)
    }
  })

  // 匹配清洗规则：结构化表单读写 / 恢复默认
  ipcMain.handle('matchConfig:get', async () => {
    try { return ok(getMatchConfigStructured()) } catch (error) { return fail(error) }
  })
  ipcMain.handle('matchConfig:saveStructured', async (
    _event, kind: 'noise' | 'priority' | 'artists', value: unknown,
  ) => {
    try {
      saveMatchConfigStructured(kind, value as any)
      songService.refreshCleaning()
      return ok(getMatchConfigStructured())
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.MATCH_CONFIG_RESET, async (
    _event, kind?: 'noise' | 'priority' | 'artists',
  ) => {
    try {
      resetMatchConfig(kind)
      songService.refreshCleaning()
      return ok(getMatchConfigStructured())
    } catch (error) { return fail(error) }
  })

  // 信息选择 / 匹配：唯一实现收敛在 SongService，IPC 只做参数校验与转发
  ipcMain.handle(IPC_CHANNELS.META_EDIT, async (
    _event, musicId: string, input: InfoSelectionInput,
  ) => {
    try { songService.applyInfoSelection(musicId, input); return ok(null) }
    catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.META_CLEAR, async (_event, musicId: string) => {
    try { songService.clearMatch(musicId); return ok(null) }
    catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.META_GET, async (_event, musicId: string) => {
    try { return ok(songService.getMeta(musicId) ?? null) }
    catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.META_DETAIL, async (_event, musicId: string) => {
    try { return ok(songService.getDetail(musicId)) } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.META_CONFIRM, async (_event, musicId: string) => {
    try { return ok(songService.confirmMatch(musicId)) }
    catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.META_REMATCH_ONE, async (_event, musicId: string) => {
    try { return ok(await songService.rematchOne(musicId)) }
    catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.META_AUTO, async (_event, track: Track) => {
    try { return ok(await songService.autoMatch(track)) }
    catch (error) { return fail(error) }
  })

  let batchCancelled = false
  ipcMain.handle('meta:batchRematch', async (event, mode: 'unmatched' | 'lowConfidence') => {
    try {
      batchCancelled = false
      return ok(await songService.batchRematch(
        mode,
        (progress) => {
          if (!event.sender.isDestroyed()) event.sender.send('meta:batchProgress', progress)
        },
        () => batchCancelled,
      ))
    } catch (error) { return fail(error) }
  })
  ipcMain.handle('meta:batchCancel', async () => { batchCancelled = true; return ok(null) })
  ipcMain.handle('meta:clearCache', async () => ok(songService.clearMatchCache()))
  ipcMain.handle('meta:cacheSize', async () => ok(songService.matchCacheSize()))

  // 媒体缓存
  ipcMain.handle(IPC_CHANNELS.CACHE_STATS, async () => ok(getCacheStats()))
  ipcMain.handle(IPC_CHANNELS.CACHE_CLEAR, async () => { clearMediaCache(); return ok(getCacheStats()) })
  ipcMain.handle(IPC_CHANNELS.CACHE_COVER, async (_event, url: string) => ok(await getCachedCover(url)))
  ipcMain.handle(IPC_CHANNELS.HOTKEY_SET, async (_event, hotkeys: AppHotkeys) => {
    try {
      // 总开关关闭时不注册，直接返回空失败列表
      if (localStore.getSettings().hotkeysEnabled === false) return ok([] as string[])
      return ok(registerHotkeys(hotkeys))
    } catch (error) { return fail(error) }
  })

  // 备份导出 / 导入
  ipcMain.handle(IPC_CHANNELS.BACKUP_EXPORT, async (_event, selection: BackupSelection) => {
    try { return ok(await exportBackup(selection)) } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.BACKUP_INSPECT, async (_event, filePath: string) => {
    try {
      return ok({ manifest: inspectBackup(filePath), files: readZip(readFileSync(filePath)) })
    } catch (error) { return fail(error) }
  })
  ipcMain.handle(IPC_CHANNELS.BACKUP_IMPORT, async (
    _event, files: Record<string, string>, selection: BackupSelection,
    strategy: ImportStrategy, manifest: BackupManifest,
  ) => {
    try {
      const report: ImportReport = applyImport(files, selection, strategy, manifest)
      songService.refreshCleaning()
      return ok(report)
    } catch (error) { return fail(error) }
  })
  ipcMain.handle('backup:prepareImport', async () => {
    try { return ok(await prepareImport()) } catch (error) { return fail(error) }
  })
  ipcMain.handle('backup:selectionDefaults', async () => ok(defaultSelection()))

  ipcMain.handle(IPC_CHANNELS.OPEN_LYRICS_WINDOW, async () => {
    handlers.openLyricsWindow()
    // 通知主窗口立即推送一次当前歌词状态，避免歌词窗口空白
    handlers.getMainWindow()?.webContents.send('lyrics:requestPush')
    return ok(null)
  })
  ipcMain.handle(IPC_CHANNELS.CLOSE_LYRICS_WINDOW, async () => {
    handlers.closeLyricsWindow()
    return ok(null)
  })
  ipcMain.on(IPC_CHANNELS.UPDATE_LYRICS, (_event, payload) => {
    handlers.updateLyrics(payload)
  })

  ipcMain.handle(IPC_CHANNELS.APP_VERSION, async () => ok(handlers.getVersion()))


  // ...
  ipcMain.handle('app:getCacheDir', async () => ok(getCacheDir()))
  ipcMain.handle('app:chooseCacheDir', async () => {
    try { return ok(await chooseCacheDir()) } catch (e) { return fail(e) }
  })
  ipcMain.handle('app:restart', async () => { restartApp(); return ok(null) })

  ipcMain.handle('app:getStorePath', async () => ok(localStore.getPath()))
  ipcMain.handle(IPC_CHANNELS.GET_DATA_PATH, async () => ok(getAppDataDir()))
  ipcMain.handle(IPC_CHANNELS.GET_DIR_STATUS, async () => ok(getDirStatus()))

  // 窗口控制：标题栏 / 任务栏显示当前曲目
  ipcMain.on(IPC_CHANNELS.SET_TITLE_BAR, (_event, title: string) => {
    handlers.getMainWindow()?.setTitle(String(title ?? '喜欢的歌慢慢听，喜欢的事慢慢做'))
  })
  ipcMain.on('window:minimize', () => handlers.getMainWindow()?.minimize())
  ipcMain.on('window:maximize', () => {
    const win = handlers.getMainWindow()
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.on('window:close', () => handlers.getMainWindow()?.close())
}
