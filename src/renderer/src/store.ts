/**
 * @file store.ts
 * @description 全局状态管理（zustand），承载播放队列、播放模式、歌词、用户、歌单等状态与持久化。
 * @dependencies zustand, ../../bridge/types（类型与默认配置）, ../../bridge/ipcClient（biliApi / metaApi / storeApi）, window.electronAPI（storeGet / storeSet / saveSettings / mergeUiConfig / queue 快照）
 * @usedBy App.tsx 及全部视图 / 组件（useAppStore）
 * @note hydrate() 从本地存储恢复状态，并在恢复队列后调 ensureTracksCached 依 song_cache 重建 metaOverrides；autoMatchTracks（加入歌单）与 ensureTracksCached（入队 / 启动恢复）是两条展示 meta 同步入口，二者都只更新内存镜像、不反写 match_*；队列仅作 UI 镜像，持久化由 Main 端 QueueService 负责。
 */
import { create } from 'zustand'
import type {
  AppSettings,
  LyricData,
  Playlist,
  PlayMode,
  PlayRecord,
  SubtitleItem,
  Track,
  TrackMeta,
  UserInfo,
  VideoChapter,
} from '../../bridge/types'
import { biliApi, metaApi, storeApi } from '../../bridge/ipcClient'
import {
  DEFAULT_AUDIO_QUALITY,
  DEFAULT_LYRICS_CONFIDENCE_THRESHOLD,
  DEFAULT_LYRICS_FONT_SIZE,
  DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
  DEFAULT_MATCH_PENDING_THRESHOLD,
} from '../../bridge/types'

/** 与主进程 settingsFile.DEFAULT_SETTINGS 保持一致（渲染层不引主进程模块） */
const defaultSettings: AppSettings = {
  theme: 'system',
  lyricsSource: 'qq',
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
  hotkeysEnabled: false,
  cacheSizeMB: 512,
  defaultVolume: 0.5,
  rememberVolume: true,
  autoNextOnEnd: true,
  retryOnFailure: false,
  preloadNext: true,
  fadeMs: 200,
  showLyrics: true,
  lyricsLowConfidenceFallback: true,
  lyricsFontSize: DEFAULT_LYRICS_FONT_SIZE,
  lyricsScrollMode: 'smooth',
  lyricsShowTranslation: true,
  autoMatchEnabled: true,
  matchAutoAdoptThreshold: DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
  matchPendingThreshold: DEFAULT_MATCH_PENDING_THRESHOLD,
  artistWhitelistMode: 'loose',
  searchCacheHours: 24,
  requestTimeoutMs: 15000,
  requestRetries: 1,
  concurrency: 3,
  proxyMode: 'system',
  proxyUrl: '',
  listFields: { title: true, artist: true, duration: true },
  startupRestorePlaylist: true,
  startupMinimizeToTray: false,
  myPlaylistMatchCoverFirst: true,
  lyricsSourcePriority: ['qq', 'netease', 'kugou'],
}

/**
 * 曲目入歌单/入队列时确保主进程侧展示快照存在（music + song_cache + 补抓字幕）。
 * fire-and-forget，按 id 去重避免同一批次重复请求；失败静默不影响播放。
 * 主进程返回 song_cache 的生效展示信息（used_* > match_* > bl_*）；匹配过的曲目据此
 * 更新 metaOverrides，保证队列/歌单优先显示 song_cache 里的名字，而不是 B 站原始标题。
 */
const cachedTrackIds = new Set<string>()
/** 歌单写操作序号：异步匹配回填时若又发生了新的歌单变更，就放弃这次回填，避免覆盖新状态 */
let playlistMutationSeq = 0
/**
 * 曲目入歌单 / 入队列 / 启动恢复时确保主进程侧展示快照存在（music + song_cache + 字幕）。
 * fire-and-forget，按 id 去重；主进程回传的 song_cache meta 只更新内存镜像，不反写 match_*。
 */
function ensureTracksCached(tracks: Track[]): void {
  for (const track of tracks ?? []) {
    // 无 cid 的曲目（收藏夹/动态流等）也交给主进程按 bvid 补页后写入 music，不能在此丢弃
    if (!track?.bvid && !track?.cid) continue
    const id = track.id || `${track.bvid}:${track.cid || 0}`
    if (cachedTrackIds.has(id)) continue
    cachedTrackIds.add(id)
    storeApi.ensureTrackCache(track).then((meta) => {
      // 仅更新内存态：song_cache 是唯一真相，重启后 hydrate 恢复队列时会再次调 ensureTracksCached，
      // 由主进程按 song_cache 重新回传 meta 重建这份镜像；不写 setTrackMetaOverride（那会
      // 持久化并反写 match_*）。键用入队时的 track.id，与队列/歌单里 track.id 保持一致，
      // resolveTrackMeta 才能命中。
      if (meta) useAppStore.setState((s) => ({ metaOverrides: { ...s.metaOverrides, [id]: meta } }))
    }).catch(() => { cachedTrackIds.delete(id) })
  }
}

/** zustand 全局状态结构：队列 / 播放模式 / 歌词 / 用户 / 歌单 / meta 覆盖等 */
interface AppState {
  // 播放队列
  queue: Track[]
  /** 高优先级「下一首播放」插队队列：优先消费，播完回到主上下文 */
  nextUp: Track[]
  /** 当前曲是否来自插队队列（插队曲播完不受单曲循环影响，回到主上下文） */
  currentFromNextUp: boolean
  currentIndex: number
  isPlaying: boolean
  currentTime: number
  duration: number
  volume: number
  playMode: PlayMode
  /** 当前音频流 URL */
  streamUrl: string

  // 歌词与字幕
  lyrics: LyricData | null
  lyricsLoading: boolean
  /** 当前生效的歌词偏移（秒）= 全局偏移 + 单曲偏移 */
  lyricsOffset: number
  /** 单曲歌词偏移（秒），key 为 musicId，持久化在 uiConfig.lyricsOffsets */
  lyricsOffsets: Record<string, number>
  subtitles: SubtitleItem[]
  chapters: VideoChapter[]

  // 用户与数据
  user: UserInfo | null
  playlists: Playlist[]
  records: PlayRecord[]
  settings: AppSettings

  // 界面
  activeView: string
  toast: { message: string; type: 'info' | 'success' | 'error' } | null
  /** 曲目元数据覆盖：自动匹配结果或用户手动修改，key 为 track.id */
  metaOverrides: Record<string, TrackMeta>
  /** 用户确认过的歌词缓存，key 为 track.id，下次播放直接调用不再重新匹配 */
  lyricsCache: Record<string, LyricData>

  // actions
  /** 替换播放上下文：用整列表替换队列、清空插队队列，从 startIndex 播放 */
  replaceContext: (tracks: Track[], startIndex?: number) => void
  /** 随机播放全部：打乱整列表作为上下文并从头播放 */
  replaceContextShuffled: (tracks: Track[]) => void
  /** 追加到当前队列末尾，不打断当前播放 */
  appendToContext: (tracks: Track[]) => void
  /** 插队到高优先级「下一首播放」队列头部，不替换上下文 */
  playNext: (tracks: Track[]) => void
  /** 从「下一首播放」队列移除指定位置 */
  removeFromNextUp: (index: number) => void
  /** 清空队列与上下文并停止播放 */
  clearQueue: () => void
  /** 从队列移除指定位置；删当前曲则跳到下一首 */
  removeFromQueue: (index: number) => void
  /** 拖动排序：只调整队列顺序，不改变上下文来源 */
  reorderQueue: (from: number, to: number) => void
  playAt: (index: number) => void
  next: () => void
  prev: () => void
  /** 当前曲目自然播放结束：按播放模式决定单曲重播 / 下一首 / 循环 */
  handleEnded: () => void
  /** 内部：按结束语义切下一首（顺序停 / 列表循环 / 随机） */
  jumpByEnded: () => void
  /** 内部：优先消费一首插队曲目，插入到当前曲之后；返回是否消费成功 */
  consumeNextUp: () => boolean
  setPlaying: (playing: boolean) => void
  setCurrentTime: (time: number) => void
  setDuration: (duration: number) => void
  setVolume: (volume: number) => void
  setPlayMode: (mode: PlayMode) => void
  setStreamUrl: (url: string) => void
  setLyrics: (lyrics: LyricData | null) => void
  setLyricsLoading: (loading: boolean) => void
  /** 相对调整当前曲目的单曲偏移（秒） */
  adjustLyricsOffset: (delta: number) => void
  /** 绝对设置某曲目的单曲偏移并持久化 */
  setTrackLyricsOffset: (trackId: string, seconds: number) => void
  /** 清除某曲目的单曲偏移 */
  resetTrackLyricsOffset: (trackId: string) => void
  /** 切歌时重算当前生效偏移 = 全局偏移(ms→s) + 单曲偏移 */
  applyTrackLyricsOffset: (trackId: string) => void
  setSubtitles: (subtitles: SubtitleItem[]) => void
  setChapters: (chapters: VideoChapter[]) => void
  setUser: (user: UserInfo | null) => void
  /** 写歌单统一入口：自带回滚 / 提示；返回是否落库成功，失败时调用方不得继续写关联数据 */
  setPlaylists: (playlists: Playlist[]) => Promise<boolean>
  /** 全应用唯一的「加入后自动匹配」入口：不同页面只调用，不各自实现 */
  autoMatchTracks: (tracks: Track[]) => Promise<void>
  addRecord: (record: PlayRecord) => void
  clearRecords: () => void
  setSettings: (settings: Partial<AppSettings>) => void
  setActiveView: (view: string) => void
  showToast: (message: string, type?: 'info' | 'success' | 'error') => void
  clearToast: () => void
  setTrackMetaOverride: (trackId: string, meta: TrackMeta | null) => void
  setLyricsCache: (trackId: string, data: LyricData | null) => void
  /** 红心：加入 / 移出「红心」歌单（没有则自动创建）；返回切换后的红心状态 */
  toggleFavorite: (track: Track) => boolean
  isFavorite: (trackId: string) => boolean
  hydrate: () => Promise<void>
}

/** 内置「红心」歌单名，收藏按钮专用，不写 playlists 表 */
const FAVORITE_PLAYLIST = '红心'

/** 全局 store 实例：所有视图与组件经 useAppStore 读写状态 */
export const useAppStore = create<AppState>((set, get) => ({
  queue: [],
  nextUp: [],
  currentFromNextUp: false,
  currentIndex: -1,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: 0.8,
  playMode: 'sequence',
  streamUrl: '',

  lyrics: null,
  lyricsLoading: false,
  lyricsOffset: 0,
  lyricsOffsets: {},
  subtitles: [],
  chapters: [],

  user: null,
  playlists: [],
  records: [],
  settings: defaultSettings,

  activeView: 'search',
  toast: null,
  metaOverrides: {},
  lyricsCache: {},

  // 替换上下文：整列表替换队列 + 清空插队队列，从 startIndex 开始
  replaceContext: (tracks, startIndex = 0) => {
    if (!tracks.length) {
      set({ queue: [], nextUp: [], currentFromNextUp: false, currentIndex: -1, currentTime: 0, isPlaying: false })
      return
    }
    const idx = Math.min(Math.max(startIndex, 0), tracks.length - 1)
    set({
      queue: tracks, nextUp: [], currentFromNextUp: false,
      currentIndex: idx, currentTime: 0, isPlaying: true,
    })
    ensureTracksCached(tracks)
  },

  // 随机播放全部：整列表打乱作为上下文，从第一首开始（起点即随机）
  replaceContextShuffled: (tracks) => {
    if (!tracks.length) {
      set({ queue: [], nextUp: [], currentFromNextUp: false, currentIndex: -1, currentTime: 0, isPlaying: false })
      return
    }
    const shuffled = [...tracks]
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = shuffled[i]
      shuffled[i] = shuffled[j]
      shuffled[j] = tmp
    }
    set({
      queue: shuffled, nextUp: [], currentFromNextUp: false,
      currentIndex: 0, currentTime: 0, isPlaying: true,
    })
    ensureTracksCached(shuffled)
  },

  // 追加队列：整列表追加到末尾，不打断当前播放
  appendToContext: (tracks) => {
    if (!tracks.length) return
    set((state) => state.queue.length
      ? { queue: [...state.queue, ...tracks] }
      : {
          queue: tracks, nextUp: [], currentFromNextUp: false,
          currentIndex: 0, currentTime: 0, isPlaying: true,
        })
    ensureTracksCached(tracks)
  },

  // 插队：整列表放到高优先级队列头部，不替换上下文
  playNext: (tracks) => {
    if (!tracks.length) return
    set((state) => ({ nextUp: [...tracks, ...state.nextUp] }))
    ensureTracksCached(tracks)
  },

  removeFromNextUp: (index) => {
    set((state) => ({ nextUp: state.nextUp.filter((_, i) => i !== index) }))
  },

  // 清空队列与上下文，停止播放
  clearQueue: () => set({
    queue: [], nextUp: [], currentFromNextUp: false,
    currentIndex: -1, currentTime: 0, duration: 0, isPlaying: false, streamUrl: '',
  }),

  // 移除指定曲目；删当前曲时下一首自然顶上，且不受单曲循环影响
  removeFromQueue: (index) => {
    const state = get()
    const { queue, currentIndex } = state
    if (index < 0 || index >= queue.length) return
    const next = queue.filter((_, i) => i !== index)
    let newIndex = currentIndex
    let isPlaying = state.isPlaying
    let fromNextUp = state.currentFromNextUp
    if (index < currentIndex) {
      newIndex = currentIndex - 1
    } else if (index === currentIndex) {
      fromNextUp = false
      if (!next.length) {
        newIndex = -1
        isPlaying = false
      } else if (currentIndex >= next.length) {
        newIndex = 0
      }
    }
    set({
      queue: next, currentIndex: newIndex, isPlaying,
      currentFromNextUp: fromNextUp,
      currentTime: index === currentIndex ? 0 : state.currentTime,
    })
  },

  // 拖动排序：只调整队列顺序，并让 currentIndex 继续指向原来那首
  reorderQueue: (from, to) => {
    const { queue, currentIndex } = get()
    if (from === to || from < 0 || from >= queue.length || to < 0 || to >= queue.length) return
    const next = queue.slice()
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    let newIndex = currentIndex
    if (from === currentIndex) newIndex = to
    else if (from < currentIndex && to >= currentIndex) newIndex = currentIndex - 1
    else if (from > currentIndex && to <= currentIndex) newIndex = currentIndex + 1
    set({ queue: next, currentIndex: newIndex })
  },

  playAt: (index) => set({
    currentIndex: index, currentTime: 0, isPlaying: true, currentFromNextUp: false,
  }),

  // 内部：优先消费一首插队曲，插到当前曲之后，播完自然回到主上下文
  consumeNextUp: () => {
    const { nextUp, currentIndex, queue } = get()
    if (!nextUp.length) return false
    const insertAt = currentIndex + 1
    const next = queue.slice()
    next.splice(insertAt, 0, nextUp[0])
    set({
      queue: next,
      nextUp: nextUp.slice(1),
      currentIndex: insertAt,
      currentFromNextUp: true,
      currentTime: 0,
      isPlaying: true,
    })
    return true
  },
  // 手动下一首：插队队列优先；单曲循环不影响手动切歌
  next: () => {
    if (get().consumeNextUp()) return
    const { currentIndex, queue, playMode } = get()
    if (!queue.length) return
    if (playMode === 'single') {
      const nextIndex = currentIndex + 1 >= queue.length ? 0 : currentIndex + 1
      set({ currentIndex: nextIndex, currentTime: 0, isPlaying: true, currentFromNextUp: false })
      return
    }
    get().jumpByEnded()
  },
  // 手动上一首：>3s 先回到本曲开头；否则上一首（列表首位则到末尾）
  prev: () => {
    const { currentIndex, queue, currentTime } = get()
    if (currentTime > 3) {
      set({ currentTime: 0 })
      return
    }
    if (!queue.length) return
    const prevIndex = currentIndex - 1 < 0 ? queue.length - 1 : currentIndex - 1
    set({ currentIndex: prevIndex, currentTime: 0, isPlaying: true, currentFromNextUp: false })
  },
  // 自然播放结束：插队优先；插队曲播完回主上下文，不受单曲循环影响
  handleEnded: () => {
    const store = get()
    if (store.consumeNextUp()) return
    const { queue, playMode, currentFromNextUp } = store
    if (!queue.length) return
    // 「结束后自动下一首」关闭时：播完当前即停（单曲循环仍按自身语义重播）
    if (store.settings.autoNextOnEnd === false && playMode !== 'single') {
      set({ currentTime: 0, isPlaying: false })
      return
    }
    if (playMode === 'single' && !currentFromNextUp) {
      // 重播本曲：audio 元素的 currentTime 由 useAudio 的 ended 回调直接归零
      set({ currentTime: 0, isPlaying: true })
      return
    }
    store.jumpByEnded()
  },
  // 按结束语义切到下一首：顺序播完停；列表循环回第一首；随机选一首（不等于当前）
  jumpByEnded: () => {
    const { currentIndex, queue, playMode } = get()
    if (!queue.length) return
    let nextIndex: number
    if (playMode === 'shuffle') {
      if (queue.length === 1) nextIndex = 0
      else {
        do { nextIndex = Math.floor(Math.random() * queue.length) } while (nextIndex === currentIndex)
      }
    } else {
      nextIndex = currentIndex + 1
      if (nextIndex >= queue.length) {
        if (playMode === 'loop') nextIndex = 0
        else {
          // 顺序播放：播完停住
          set({ currentTime: 0, isPlaying: false, currentFromNextUp: false })
          return
        }
      }
    }
    set({ currentIndex: nextIndex, currentTime: 0, isPlaying: true, currentFromNextUp: false })
  },
  setPlaying: (isPlaying) => set({ isPlaying }),
  setCurrentTime: (currentTime) => set({ currentTime }),
  setDuration: (duration) => set({ duration }),
  setVolume: (volume) => {
    // 同步更新 settings 切片，否则下一次 setSettings 会用旧 volume 覆盖并写回主进程
    const settings = { ...get().settings, volume }
    set({ volume, settings })
    storeApi.setSettings(settings).catch(() => {})
  },
  setPlayMode: (playMode) => {
    const settings = { ...get().settings, playMode }
    set({ playMode, settings })
    storeApi.setSettings(settings).catch(() => {})
  },
  setStreamUrl: (streamUrl) => set({ streamUrl }),
  setLyrics: (lyrics) => set({ lyrics }),
  setLyricsLoading: (lyricsLoading) => set({ lyricsLoading }),

  /** 单曲偏移写 uiConfig，采用主进程 merge 避免覆盖其它界面状态 */
  setTrackLyricsOffset: (trackId, seconds) => {
    const offsets = { ...get().lyricsOffsets }
    if (Math.abs(seconds) < 0.001) delete offsets[trackId]
    else offsets[trackId] = Math.round(seconds * 1000) / 1000
    set({ lyricsOffsets: offsets })
    window.electronAPI.mergeUiConfig({ lyricsOffsets: offsets }).catch(() => {})
    get().applyTrackLyricsOffset(trackId)
  },
  resetTrackLyricsOffset: (trackId) => get().setTrackLyricsOffset(trackId, 0),
  applyTrackLyricsOffset: (trackId) => {
    set({ lyricsOffset: get().lyricsOffsets[trackId] ?? 0 })
  },
  adjustLyricsOffset: (delta) => {
    const st = get()
    const track = st.queue[st.currentIndex]
    if (!track) return
    st.setTrackLyricsOffset(track.id, (st.lyricsOffsets[track.id] ?? 0) + delta)
  },
  setSubtitles: (subtitles) => set({ subtitles }),
  setChapters: (chapters) => set({ chapters }),
  setUser: (user) => set({ user }),
  setPlaylists: (playlists) => {
    const seq = ++playlistMutationSeq
    const previous = get().playlists
    set({ playlists })
    // 返回 Promise<boolean>：调用方既能拿到失败提示 / 回滚保护，
    // 也能在必须等落库的场景 await，并据返回值决定是否继续写关联数据
    return storeApi.setPlaylists(playlists).then(
      async () => {
        // 主进程按 song_cache 重建的曲目才是展示真相源；刚写入的乐观对象仍带 B 站原始标题 / UP 主。
        // 落库成功后立刻重载，让「发现音乐 / 搜索 → 加入歌单」马上显示匹配后的歌名歌手。
        const fresh = await storeApi.getPlaylists().catch(() => null)
        if (fresh && get().playlists === playlists) set({ playlists: fresh })
        return true
      },
      (error: any) => {
        // 落库失败时回滚乐观更新，避免「界面有、数据库没有」
        if (get().playlists === playlists) set({ playlists: previous })
        get().showToast(`歌单保存失败：${error?.message ?? '未知错误'}`, 'error')
        return false
      },
    )
  },
  autoMatchTracks: async (tracks) => {
    const seq = playlistMutationSeq
    await Promise.all((tracks ?? []).map(async (track) => {
      try {
        const { meta, id: matchedId } = await metaApi.autoMatch(track)
        // 只更新内存 metaOverrides，与入队路径 ensureTracksCached 保持一致：
        // autoMatch 已由主进程通过 admitCandidate 正确写入 match_* 与 song_cache；
        // 展示镜像不参与持久化写库（主进程不提供 match_* 反写路径），
        // 避免把展示名（可能是 used_title 清洗名）当成平台匹配名写回 match_*。
        // 下次进入歌单 / 入队时由主进程按 song_cache 重新回传 meta 填充镜像，
        // 保证展示始终以 song_cache 为准。
        if (meta) {
          // 用主进程归一化后的真实 id 写 key：搜索结果 id 可能是 bvid:0，
          // 直接拿它当 key 会让 metaOverrides 与真实曲目对不上，展示镜像永远读不到。
          const id = matchedId || (Number(track.cid) ? `${track.bvid}:${track.cid}` : track.id)
          if (id) useAppStore.setState((s) => ({ metaOverrides: { ...s.metaOverrides, [id]: meta } }))
        }
      } catch {
        // 匹配失败不影响入歌单/导入，保留 B 站原始信息
      }
    }))
    // 匹配结果（song_cache）落库后再次重载：即使 track.id 是搜索结果的 bvid:0，
    // 也能用主进程生成的真实 id / used_* 覆盖界面，避免只显示原始标题。
    const fresh = await storeApi.getPlaylists().catch(() => null)
    if (fresh && seq === playlistMutationSeq) useAppStore.setState({ playlists: fresh })
  },
  addRecord: (record) =>
    set((state) => ({ records: [record, ...state.records].slice(0, 5000) })),
  clearRecords: () => {
    set({ records: [] })
    storeApi.clearRecords().catch(() => {})
  },
  setSettings: (partial) => {
    const settings = { ...get().settings, ...partial }
    // 乐观更新：选中后立即生效，避免回弹
    set({ settings, volume: settings.volume, playMode: settings.playMode })
    // 保存后用主进程回读的最终配置再更新一次，字段路径与写入保持一致；
    // 不再另发全量读取覆盖本地状态。
    window.electronAPI.saveSettings(settings)
      .then((saved: AppSettings | undefined) => {
        if (!saved) return
        const cur = get().settings
        if (JSON.stringify(saved) !== JSON.stringify(cur)) {
          set({ settings: saved, volume: saved.volume, playMode: saved.playMode })
        }
      })
      .catch(() => {})
  },
  setActiveView: (activeView) => set({ activeView }),
  showToast: (message, type = 'info') => {
    set({ toast: { message, type } })
    setTimeout(() => {
      if (get().toast?.message === message) set({ toast: null })
    }, 3200)
  },
  clearToast: () => set({ toast: null }),

  setTrackMetaOverride: (trackId, meta) => {
    // 只更新内存展示镜像。真正的写库由调用方在前面完成的 metaApi.edit / metaApi.clear
    // （applyInfoSelection / clearMeta）负责，它们已完整写 match_* 与 song_cache。
    // 这份镜像不入持久化（主进程不提供 trackMetaOverrides 写入，也无反写 match_* 的路径），
    // 下次进入歌单 / 入队时由主进程按 song_cache 重新回传填充。
    const next = { ...get().metaOverrides }
    if (meta) next[trackId] = meta
    else delete next[trackId]
    set({ metaOverrides: next })
  },

  setLyricsCache: (trackId, data) => {
    const next = { ...get().lyricsCache }
    if (data) next[trackId] = data
    else delete next[trackId]
    set({ lyricsCache: next })
    window.electronAPI.storeSet('lyricsCache', next).catch(() => {})
  },

  isFavorite: (trackId) => {
    const fav = get().playlists.find((p) => p.name === FAVORITE_PLAYLIST)
    return Boolean(fav?.tracks.some((t) => t.id === trackId))
  },

  toggleFavorite: (track) => {
    const playlists = get().playlists
    let fav = playlists.find((p) => p.name === FAVORITE_PLAYLIST)
    const exists = Boolean(fav?.tracks.some((t) => t.id === track.id))
    let next: Playlist[]
    if (!fav) {
      fav = {
        id: `fav-${Date.now()}`,
        name: FAVORITE_PLAYLIST,
        tracks: [track],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        source: 'local',
      }
      next = [fav, ...playlists]
    } else {
      next = playlists.map((p) =>
        p.name === FAVORITE_PLAYLIST
          ? {
              ...p,
              tracks: exists ? p.tracks.filter((t) => t.id !== track.id) : [...p.tracks, track],
              updatedAt: Date.now(),
            }
          : p,
      )
    }
    // 与新建歌单走同一条带回滚 / 提示的落库链路，不再静默吞错
    void get().setPlaylists(next)
    return !exists
  },

  /** 从本地存储恢复状态（含 queue.json 队列快照） */
  hydrate: async () => {
    try {
      const [settings, playlists, records, user, metaOverrides, lyricsCache, uiConfig, savedQueue] = await Promise.all([
        storeApi.getSettings(),
        storeApi.getPlaylists(),
        storeApi.getRecords(),
        biliLoginStatus(),
        window.electronAPI
          .storeGet<Record<string, TrackMeta>>('trackMetaOverrides')
          .catch(() => null),
        window.electronAPI
          .storeGet<Record<string, LyricData>>('lyricsCache')
          .catch(() => null),
        window.electronAPI
          .storeGet<{ lyricsOffsets?: Record<string, number> }>('uiConfig')
          .catch(() => null),
        window.electronAPI.loadQueueSnapshot().catch(() => null),
      ])
      const s = settings ?? defaultSettings
      // 音量记忆关闭时，启动固定用默认音量；开启时恢复上次实际音量
      const volume = s.rememberVolume === false
        ? (s.defaultVolume ?? 0.5)
        : (s.volume ?? 0.5)
      const offsets = uiConfig?.lyricsOffsets ?? {}
      // 恢复队列：只还原列表与当前索引，不自动播放；索引越界时归零
      restoringQueue = true
      let queue: Track[] = []
      let nextUp: Track[] = []
      let currentIndex = -1
      let currentFromNextUp = false
      if (savedQueue && Array.isArray(savedQueue.queue) && savedQueue.queue.length) {
        queue = savedQueue.queue
        nextUp = Array.isArray(savedQueue.nextUp) ? savedQueue.nextUp : []
        currentIndex = Number.isFinite(savedQueue.currentIndex)
          && savedQueue.currentIndex >= 0 && savedQueue.currentIndex < queue.length
          ? savedQueue.currentIndex : 0
        currentFromNextUp = Boolean(savedQueue.currentFromNextUp)
      }
      set({
        settings: s,
        volume,
        playMode: s.playMode ?? 'sequence',
        playlists: playlists ?? [],
        records: records ?? [],
        user,
        metaOverrides: metaOverrides ?? {},
        lyricsCache: lyricsCache ?? {},
        lyricsOffsets: offsets,
        lyricsOffset: 0,
        queue, nextUp, currentIndex, currentFromNextUp,
        isPlaying: false, currentTime: 0,
      })
      // 恢复的队列/插队曲目同样走 music 链路：与加入歌单一致，保证每首都有 music 行与 song_cache 快照
      ensureTracksCached([...queue, ...nextUp])
      // 恢复完成后复位标记，后续队列变更正常同步
      setTimeout(() => { restoringQueue = false }, 0)
    } catch {
      // 首次启动，存储为空，使用默认状态
      restoringQueue = false
    }
  },
}))

/** hydrate 时拉取登录态，未登录返回 null，网络失败静默降级 */
async function biliLoginStatus(): Promise<UserInfo | null> {
  try {
    const info = await biliApi.loginStatus()
    return info.isLogin ? info : null
  } catch {
    return null
  }
}

/**
 * 队列持久化：队列常驻内存，变更时节流同步到主进程的内存镜像，
 * 真正的 queue.json 落盘只发生在应用退出（主进程 before-quit）。
 * hydrate 恢复队列时打标记，避免用初始值覆盖刚读回的队列。
 */
let restoringQueue = false
let queueSyncTimer: ReturnType<typeof setTimeout> | null = null
useAppStore.subscribe((state, prev) => {
  if (restoringQueue) return
  const changed = state.queue !== prev.queue
    || state.nextUp !== prev.nextUp
    || state.currentIndex !== prev.currentIndex
    || state.currentFromNextUp !== prev.currentFromNextUp
    || state.playMode !== prev.playMode
  if (!changed) return
  if (queueSyncTimer) clearTimeout(queueSyncTimer)
  queueSyncTimer = setTimeout(() => {
    queueSyncTimer = null
    const s = useAppStore.getState()
    void window.electronAPI.saveQueueSnapshot({
      queue: s.queue, nextUp: s.nextUp, currentIndex: s.currentIndex,
      currentFromNextUp: s.currentFromNextUp, playMode: s.playMode, updatedAt: Date.now(),
    }).catch(() => {})
  }, 300)
})
