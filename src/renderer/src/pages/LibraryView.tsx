/**
 * @file LibraryView.tsx
 * @description 音乐库页面：我的歌单（新建 / 重命名 / 删除、拖拽与菜单排序、曲目批量操作、匹配信息详情），以及 B 站收藏 / 订阅合集 / 稍后再看 / 关注视频数据源视图，并提供 QQ 音乐歌单导入入口（链接按钮 / 导入弹窗 / 进度 / 取消 / 逐曲确认 / 手动选择 B 站音源）。
 * @dependencies react, lucide-react, ../../../bridge/ipcClient（biliApi / lyricsApi / metaApi / qqApi / storeApi / toFriendlyError）, ../store（useAppStore）, ../utils（toTrack / uid / stripHtml / normalizeCover）, ../components/TrackCollectionList、CoverImage、Dialog、../overlays/MatchDetailModal, ../../../bridge/types（Playlist / QQImportProgress / Track）
 * @usedBy App.tsx（导航「我的歌单」syncSource=null，及收藏夹 / 订阅合集 / 稍后再看 / 关注等 syncSource 视图）
 * @note QQ 导入进度用独立浮窗展示：无关闭入口，只能缩小成角落小条，完成后自动消失；确认界面为左右分栏工作台（左曲目、右固定搜选面板），点曲目直接用 QQ 歌名搜 B 站，过期搜索结果丢弃。确认后 QQ 歌名 / 歌手 / 封面写 match_*、QQ 歌词按 songId 写 lyrics 表，不再用 B 站标题二次匹配。歌单最多 999 首；分组「选择展示」是草稿态，必须点「保存并展示」才生效。
 */
import { useEffect, useRef, useState } from 'react'
import {
  Plus, Trash2, FolderPlus, Music2, Link2, Loader2, ChevronLeft,
  Save, Check, Play, Pencil, SlidersHorizontal, FolderOpen,
  MoreHorizontal, GripVertical, ArrowUp, ArrowDown, ListPlus, ListChecks, Search, X,
  CheckCircle2, AlertCircle, Minus,
} from 'lucide-react'
import { biliApi, lyricsApi, metaApi, qqApi, storeApi, toFriendlyError } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import { toTrack, uid, stripHtml, normalizeCover } from '../utils'
import { TrackCollectionList } from '../components/TrackCollectionList'
import { MatchDetailModal } from '../overlays/MatchDetailModal'
import { CoverImage } from '../components/CoverImage'
import { PromptDialog, ConfirmDialog } from '../components/Dialog'
import type {
  MetaCandidate, Playlist, QQImportProgress, QQImportedItem, SearchVideo, Track,
} from '../../../bridge/types'

interface LibraryViewProps {
  onPlayTracks: (tracks: Track[], index: number) => void
  onAddToPlaylist: (track: Track) => void
  /** 批量加入歌单（合集展开后的单P / 单曲） */
  onAddTracksToPlaylist: (tracks: Track[]) => void
  onAddToQueue: (track: Track) => void
  syncSource: string | null
}

/** B 站收藏夹 / 合集的分组条目 */
interface BiliGroup {
  id: number
  name: string
  count: number
  cover?: string
}

/** 持久化到本地的界面配置 */
interface UiConfig {
  visibleGroups?: Record<string, number[]>
  lastPlaylistId?: string
}

export function LibraryView({ onPlayTracks, onAddToPlaylist, onAddTracksToPlaylist, onAddToQueue, syncSource }: LibraryViewProps) {
  const {
    playlists, setPlaylists, user, showToast,
    appendToContext, setTrackMetaOverride, setLyricsCache, autoMatchTracks,
  } = useAppStore()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [biliItems, setBiliItems] = useState<any[]>([])
  const [biliTitle, setBiliTitle] = useState('')
  const [loading, setLoading] = useState(false)
  /** 收藏/订阅直连 B 站 API，不落库；加载失败（未登录/离线）时给持久提示 */
  const [biliLoadFailed, setBiliLoadFailed] = useState(false)
  const [importUrl, setImportUrl] = useState('')
  const [showImport, setShowImport] = useState(false)
  /** QQ 音乐歌单导入进度：非空即显示独立进度窗（B 站导入时保持 null） */
  const [importProgress, setImportProgress] = useState<QQImportProgress | null>(null)
  /** 进度窗是否已缩小成角落小条：进度窗不可关闭，只能缩小 / 展开 */
  const [qqProgressMinimized, setQqProgressMinimized] = useState(false)
  /** QQ 导入待确认列表：自动预匹配 + 手动选择 B 站音源，确认后才建歌单写 match_* */
  const [qqReview, setQqReview] = useState<{ name: string; items: QQImportedItem[] } | null>(null)
  /** 分栏工作台当前选中的曲目行；搜索词 / 结果固定属于这一行 */
  const [qqSelectedIndex, setQqSelectedIndex] = useState<number | null>(null)
  const [qqKeyword, setQqKeyword] = useState('')
  const [qqResults, setQqResults] = useState<SearchVideo[]>([])
  const [qqSearching, setQqSearching] = useState(false)
  /** 搜索序号：切换行或重复搜索时丢弃过期结果，避免 A 行的结果跑到 B 行 */
  const qqSearchSeqRef = useRef(0)
  /** 我的歌单右键「匹配信息详情」 */
  const [detailTrack, setDetailTrack] = useState<Track | null>(null)
  const [dialog, setDialog] = useState<
    | { type: 'create' }
    | { type: 'rename'; playlist: Playlist }
    | { type: 'delete'; playlist: Playlist }
    | null
  >(null)

  /** 我的收藏 / 订阅合集统一：分组卡片网格 + 选择展示 + 每个卡片可点开 */
  const [groups, setGroups] = useState<BiliGroup[]>([])
  /** 草稿：勾选后不立即生效，必须点「保存并展示」 */
  const [draftIds, setDraftIds] = useState<Set<number>>(new Set())
  /** 已保存并生效（会展示在合集中）的分组 id */
  const [savedIds, setSavedIds] = useState<Set<number>>(new Set())
  const [activeGroup, setActiveGroup] = useState<BiliGroup | null>(null)
  const [dirty, setDirty] = useState(false)
  /** 「选择展示X」面板是否展开（展开时主内容区显示卡片网格） */
  const [pickerOpen, setPickerOpen] = useState(false)
  /** 歌单列表：三点菜单的目标 id / 拖拽中的 id */
  const [menuId, setMenuId] = useState<string | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const [trackFilter, setTrackFilter] = useState('')
  /** 批量操作：是否进入批量模式、已选中的行 key（bvid:cid） */
  const [batchMode, setBatchMode] = useState(false)
  const [batchSelected, setBatchSelected] = useState<Set<string>>(new Set())
  const [batchEntries, setBatchEntries] = useState<Array<{ key: string; title: string; tracks: Track[] }>>([])
  const [batchLoading, setBatchLoading] = useState(false)
  /** 我的歌单：批量勾选模式与已选曲目 id */
  const [plBatchMode, setPlBatchMode] = useState(false)
  const [plBatchSelected, setPlBatchSelected] = useState<Set<string>>(new Set())
  /** uiConfig 读取完成后重跑「恢复上次歌单」，避免异步读到晚于恢复逻辑 */
  const [uiReady, setUiReady] = useState(false)
  const uiConfigRef = useRef<UiConfig>({})

  const selected = playlists.find((p) => p.id === selectedId)
  const grouped = syncSource === 'favorites' || syncSource === 'collections'
  const isCollections = syncSource === 'collections'
  const groupLabel = syncSource === 'favorites' ? '收藏夹' : '合集'
  const pageTitle = syncSource === 'favorites' ? '我的收藏' :
    syncSource === 'collections' ? '订阅合集' : (biliTitle || '加载中…')
  const pickerLabel = `选择展示${isCollections ? '合集' : '收藏'}`

  /** 把界面配置写入本地存储，启动时直接读取 */
  const persistUi = (patch: Partial<UiConfig>) => {
    const next: UiConfig = { ...uiConfigRef.current, ...patch }
    uiConfigRef.current = next
    window.electronAPI.storeSet('uiConfig', next).catch(() => {})
  }

  useEffect(() => {
    window.electronAPI
      .storeGet<UiConfig>('uiConfig')
      .then((cfg) => { uiConfigRef.current = cfg ?? {}; setUiReady(true) })
      .catch(() => setUiReady(true))
  }, [])

  /** QQ 音乐歌单导入进度 */
  useEffect(() => qqApi.onImportProgress(setImportProgress), [])

  /** 关闭三点菜单：点击空白处 */
  useEffect(() => {
    if (!menuId) return
    const close = () => setMenuId(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [menuId])

  /** 我的歌单：默认选中上次或第一个歌单 */
  useEffect(() => {
    if (syncSource) return
    if (selectedId && playlists.some((p) => p.id === selectedId)) return
    const restoreLast = useAppStore.getState().settings.startupRestorePlaylist !== false
    const saved = restoreLast
      ? playlists.find((p) => p.id === uiConfigRef.current.lastPlaylistId)
      : undefined
    const fallback = saved?.id ?? playlists[0]?.id ?? null
    if (fallback) setSelectedId(fallback)
  }, [syncSource, playlists, selectedId, uiReady])

  const normalizeGroups = (raw: any): BiliGroup[] => {
    const list = Array.isArray(raw) ? raw : (raw?.list ?? [])
    return list
      .map((x: any) => ({
        id: Number(x.id ?? x.media_id ?? x.season_id ?? 0),
        name: String(x.title ?? x.name ?? '未命名'),
        count: Number(x.media_count ?? x.count ?? 0),
        cover: x.cover,
      }))
      .filter((g: BiliGroup) => g.id > 0)
  }

  const loadContents = async (id: number): Promise<any[]> => {
    if (isCollections) {
      const res = await biliApi.collectionContents(id)
      return res?.medias ?? res?.archives ?? []
    }
    const first = await biliApi.favoriteContents(id, 1)
    const items: any[] = [...(first?.medias ?? [])]
    const total = Number(first?.info?.media_count ?? items.length)
    const pages = Math.min(Math.ceil(total / 40), 10)
    for (let pn = 2; pn <= pages; pn++) {
      const more = await biliApi.favoriteContents(id, pn).catch(() => null)
      if (!more?.medias?.length) break
      items.push(...more.medias)
    }
    return items
  }

  /**
   * 收藏 / 订阅 / 稍后再看 / 关注的条目通常只有 bvid 没有 cid。
   * 按 bvid 补第一页 cid，保证 toTrack 生成 id = bvid:真实cid，
   * 入队 / 入歌单才能正确写 music / lyrics / song_cache（cid=0 会全部挤在同一行）。
   */
  const hydrateCids = async (items: any[]): Promise<any[]> => {
    const missing = (items ?? []).filter((x) => x && !x.cid && x.bvid)
    if (!missing.length) return items ?? []
    await Promise.all(missing.map(async (x) => {
      const pages = await biliApi.pageList(x.bvid).catch(() => [] as any[])
      const first = pages.find((p) => p?.cid) ?? pages[0]
      if (first?.cid) x.cid = first.cid
    }))
    return items
  }

  // 切换数据源：加载分组列表 / 普通列表
  useEffect(() => {
    if (!syncSource) return
    setBiliItems([])
    setBiliTitle('')
    setGroups([])
    setActiveGroup(null)
    setDirty(false)
    setPickerOpen(false)
    setBiliLoadFailed(false)
    setLoading(true)

    const load = async () => {
      try {
        const cfg = await window.electronAPI.storeGet<UiConfig>('uiConfig').catch(() => null)
        if (cfg) uiConfigRef.current = cfg
        if (grouped) {
          // 冷启动时 store 里的 user 可能还没 hydrate；主动取一次登录态拿真实 mid，
          // 主进程还会再用缓存 userInfo / Cookie DedeUserID 兜底，避免「0 个收藏夹」。
          let mid = user?.mid ?? 0
          if (!mid) {
            try {
              const info = await biliApi.loginStatus()
              mid = info?.mid ?? 0
            } catch {
              mid = 0
            }
          }
          const raw = syncSource === 'favorites'
            ? await biliApi.favoritePlaylists(mid)
            : await biliApi.collections(mid)
          const g = normalizeGroups(raw)
          setGroups(g)
          const saved = uiConfigRef.current.visibleGroups?.[syncSource]
          const ids = saved?.length
            ? g.filter((x) => saved.includes(x.id)).map((x) => x.id)
            : g.map((x) => x.id)
          setSavedIds(new Set(ids))
          setDraftIds(new Set(ids))
          setBiliTitle(pageTitle)
        } else if (syncSource === 'watchlater') {
          setBiliItems(await hydrateCids(await biliApi.watchLater()))
          setBiliTitle('稍后再看')
        } else if (syncSource === 'following') {
          setBiliItems(await hydrateCids(await biliApi.followingVideos(1)))
          setBiliTitle('关注的 UP 主投稿')
        }
      } catch (error) {
        setBiliLoadFailed(true)
        showToast(toFriendlyError(error), 'error')
      } finally {
        setLoading(false)
      }
    }
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncSource, user?.mid])

  // 点开某个分组卡片后加载其内容
  useEffect(() => {
    if (!grouped || !activeGroup) return
    let cancelled = false
    setLoading(true)
    const load = async () => {
      try {
        const items = await hydrateCids(await loadContents(activeGroup.id))
        if (!cancelled) {
          setBiliItems(items)
          setBiliTitle(activeGroup.name)
        }
      } catch (error) {
        if (!cancelled) showToast(toFriendlyError(error), 'error')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGroup, syncSource])

  const doCreatePlaylist = (name: string) => {
    if (!name) return
    const playlist: Playlist = {
      id: uid(), name, tracks: [],
      createdAt: Date.now(), updatedAt: Date.now(), source: 'local',
    }
    setPlaylists([...playlists, playlist])
    setSelectedId(playlist.id)
    setDialog(null)
    showToast('歌单已创建', 'success')
  }

  const doDeletePlaylist = (playlist: Playlist) => {
    setPlaylists(playlists.filter((p) => p.id !== playlist.id))
    if (selectedId === playlist.id) setSelectedId(null)
    setDialog(null)
    showToast('歌单已删除', 'success')
  }

  const doRenamePlaylist = (playlist: Playlist, name: string) => {
    if (!name) return
    setPlaylists(playlists.map((p) => (p.id === playlist.id ? { ...p, name, updatedAt: Date.now() } : p)))
    setDialog(null)
  }

  /** 歌单排序：把 from 位置移动到 to 位置 */
  const movePlaylist = (from: number, to: number) => {
    if (from < 0 || to < 0 || from >= playlists.length || to >= playlists.length || from === to) return
    const next = [...playlists]
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item)
    setPlaylists(next)
  }

  /** 三点菜单里的「上移 / 下移」 */
  const shiftPlaylist = (index: number, delta: number) => {
    movePlaylist(index, index + delta)
    setMenuId(null)
  }

  /** 拖拽：放下时把拖动项插到目标项位置 */
  const handleDrop = (targetId: string) => {
    setDragOverId(null)
    if (!dragId || dragId === targetId) { setDragId(null); return }
    const from = playlists.findIndex((p) => p.id === dragId)
    const to = playlists.findIndex((p) => p.id === targetId)
    movePlaylist(from, to)
    setDragId(null)
  }

  const selectPlaylist = (id: string | null) => {
    setSelectedId(id)
    setTrackFilter('')
    setMenuId(null)
    setPlBatchMode(false)
    setPlBatchSelected(new Set())
    persistUi({ lastPlaylistId: id ?? '' })
  }

  const syncToLocal = () => {
    if (!biliItems.length) return
    // 歌单最多 999 首（B 站上限），同步时只取前 999 首
    const tracks = biliItems.map((item) => toTrack(item)).slice(0, 999)
    const playlist: Playlist = {
      id: uid(), name: biliTitle || 'B站同步歌单', tracks,
      createdAt: Date.now(), updatedAt: Date.now(), source: 'bilibili',
    }
    const next = [...playlists, playlist]
    void (async () => {
      // setPlaylists 自带回滚 / 提示；等它落库完成再匹配，避免匹配写到占位行
      await setPlaylists(next)
    })()
    setSelectedId(playlist.id)
    showToast(`已同步 ${tracks.length} 首到本地歌单`, 'success')
    void autoMatchTracks(tracks)
  }

  /** 保存 B 站导入结果；QQ 导入走 saveQQReview，不在这里二次匹配 */
  const saveImportedPlaylist = (
    tracks: Track[], name: string, source: Playlist['source'], message: string,
  ) => {
    const playlist: Playlist = {
      id: uid(), name, tracks,
      createdAt: Date.now(), updatedAt: Date.now(), source,
    }
    const next = [...playlists, playlist]
    void (async () => {
      await setPlaylists(next)
    })()
    setSelectedId(playlist.id)
    setImportUrl('')
    setShowImport(false)
    showToast(message, 'success')
    void autoMatchTracks(tracks)
  }

  /** QQ 音乐歌曲页 URL，写进 match 来源与歌词 source_url，详情弹窗直接读库 */
  const qqSongUrl = (songId: string): string =>
    songId ? `https://y.qq.com/n/ryqq/songDetail/${songId}` : ''

  /**
   * QQ 导入确认：把用户选中的 B 站音源 + QQ 信息一次性落库。
   * - QQ 的歌名 / 歌手 / 封面写进 match_*（match_source='qq'，match_status=3 手动确认）
   * - QQ 歌词按 songId 精确取回，写进 lyrics 表 source='qq' 并选中
   * - 不调 autoMatchTracks，避免 B 站标题二次猜测覆盖 QQ 信息
   */
  const saveQQReview = async () => {
    if (!qqReview) return
    const ready = qqReview.items.filter((item): item is QQImportedItem & { track: Track } => Boolean(item.track))
    if (!ready.length) return showToast('请至少为一首歌选择 B 站音源', 'error')
    setLoading(true)
    try {
      const tracks = ready.map((item) => item.track)
      const playlist: Playlist = {
        id: uid(), name: qqReview.name, tracks,
        createdAt: Date.now(), updatedAt: Date.now(), source: 'qq',
      }
      const next = [...playlists, playlist]
      // 先落库生成 music 行，再写 match_* / lyrics，否则写入会落到占位行；
      // setPlaylists 自带回滚 / 提示，失败即中止，不再写关联数据
      if (!(await setPlaylists(next))) return
      setSelectedId(playlist.id)

      for (const item of ready) {
        const candidate: MetaCandidate = {
          source: 'qq',
          songId: item.qq.songId,
          title: item.qq.title,
          artist: item.qq.artist,
          cover: item.qq.cover,
        }
        const songUrl = qqSongUrl(item.qq.songId)
        try {
          await metaApi.edit(item.track.id, {
            edit: { title: item.qq.title, artist: item.qq.artist, cover: item.qq.cover },
            candidate,
            sources: { coverSource: 'qq', coverSourceUrl: songUrl || item.qq.cover },
          })
          setTrackMetaOverride(item.track.id, {
            title: item.qq.title, artist: item.qq.artist, cover: item.qq.cover,
            source: 'qq', songId: item.qq.songId, manual: true, confirmed: true,
          })
        } catch {
          // 单曲写入失败不影响整单，保留 B 站原始信息
        }
        // 按 QQ songId 精确取词：只写 lyrics 表，不反写 music 的歌词来源列
        if (item.qq.songId) {
          try {
            const lyric = await lyricsApi.byCandidate(candidate)
            if (lyric?.lines?.length) {
              await window.electronAPI.saveSearchLyrics(
                item.track.id, lyric, 1, 'qq', item.qq.songId, songUrl,
              )
              await lyricsApi.select(item.track.id, 'qq')
              setLyricsCache(item.track.id, lyric)
            }
          } catch {
            // 取词失败不影响播放，播放时按既有规则回退 B 站字幕
          }
        }
      }

      const skipped = qqReview.items.length - ready.length
      showToast(
        `已从 QQ 音乐导入「${qqReview.name}」${ready.length} 首${skipped ? `，${skipped} 首未匹配已跳过` : ''}`,
        'success',
      )
      setQqReview(null)
      setQqSelectedIndex(null)
      setQqResults([])
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setLoading(false)
    }
  }

  /** 手动匹配：按关键词搜 B 站视频（无 Cookie，与自动匹配一致）；过期结果直接丢弃 */
  const searchQQMatches = async (keyword: string) => {
    const text = keyword.trim()
    if (!text) return
    const seq = ++qqSearchSeqRef.current
    setQqSearching(true)
    setQqResults([])
    try {
      const results = await qqApi.searchVideos(text)
      if (seq === qqSearchSeqRef.current) setQqResults(results)
    } catch (error) {
      if (seq === qqSearchSeqRef.current) {
        showToast(toFriendlyError(error), 'error')
        setQqResults([])
      }
    } finally {
      if (seq === qqSearchSeqRef.current) setQqSearching(false)
    }
  }

  /** 分栏工作台：选中左侧某首歌，右侧固定面板直接用 QQ 歌名搜索（再点同一行则重搜） */
  const selectQQRow = (index: number, title: string) => {
    const keyword = title.trim()
    setQqSelectedIndex(index)
    setQqKeyword(keyword)
    setQqResults([])
    setQqSearching(false)
    if (keyword) void searchQQMatches(keyword)
  }

  /** 手动匹配：点选 B 站视频 → 按 QQ 曲目时长选 P → 组装可播放曲目 */
  const pickQQVideo = async (index: number, video: SearchVideo) => {
    if (!qqReview) return
    const item = qqReview.items[index]
    if (!item) return
    setLoading(true)
    try {
      const track = await qqApi.resolveVideo(video, item.qq.duration)
      if (!track) throw new Error('该视频无法解析出可播放音源')
      const items = qqReview.items.slice()
      items[index] = { ...item, track, matchedBy: 'manual' }
      setQqReview({ ...qqReview, items })
      qqSearchSeqRef.current++
      // 保留当前选中行，方便连续改选；只清空搜索结果，避免旧视频列表残留
      setQqResults([])
      setQqSearching(false)
      showToast('已手动选择 B 站音源', 'success')
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setLoading(false)
    }
  }

  const importExternalPlaylist = async () => {
    const raw = importUrl.trim()
    if (!raw) return
    setLoading(true)
    setImportProgress(null)
    try {
      // QQ 音乐歌单链接 / 纯数字歌单 id：先拉取并自动预匹配，进入待确认列表
      if (await qqApi.parsePlaylistInput(raw)) {
        setQqProgressMinimized(false)
        const result = await qqApi.importPlaylist(raw)
        if (result.cancelled && !result.items.length) throw new Error('导入已取消')
        if (!result.items.length) throw new Error('QQ 音乐歌单里没有曲目')
        setQqReview({ name: result.name, items: result.items })
        qqSearchSeqRef.current++
        // 默认选中第一首，右侧工作台一打开就按歌名搜好
        selectQQRow(0, result.items[0].qq.title)
        setImportUrl('')
        setShowImport(false)
        const unmatched = result.items.filter((item) => !item.track).length
        showToast(
          `「${result.name}」已拉取 ${result.items.length} 首，${unmatched ? `${unmatched} 首待手动匹配` : '请确认匹配结果'}`,
          unmatched ? 'info' : 'success',
        )
        return
      }

      const resolved = await biliApi.resolveImportLink(raw)
      if (!resolved) throw new Error('无法识别该链接，请检查是否粘贴完整')

      let tracks: Track[] = []
      let name = '导入的歌单'
      if (resolved.type === 'video' && resolved.bvid) {
        const details = await biliApi.videoDetails(resolved.bvid)
        // view 接口自带完整 pages（含每P part/duration/first_frame），与 details 同一次请求；
        // 优先用它，pagelist 仅作兜底，避免单独请求失败时退化成「总标题 + 总时长」的单曲。
        const detailPages: any[] = Array.isArray(details?.pages) ? details.pages : []
        const pages: any[] = detailPages.length
          ? detailPages
          : await biliApi.pageList(resolved.bvid).catch(() => [] as any[])

        // UP 主合集（ugc_season）：一个 BV 链接往往挂着整个合集，每集是独立 bvid。
        // 必须展开全部剧集，否则只导入当前这一集（用户反馈「合集只导入一个音乐」）。
        const episodes: any[] = (details?.ugc_season?.sections ?? [])
          .flatMap((section: any) => section?.episodes ?? [])
          .filter((ep: any) => ep?.bvid)
        if (episodes.length > 1) {
          tracks = episodes.map((ep: any) => {
            const arc = ep.arc ?? {}
            const firstPage = ep.page ?? {}
            return toTrack({
              bvid: ep.bvid,
              cid: firstPage.cid ?? ep.cid,
              title: arc.title || ep.title || details.title,
              author: arc.author?.name || details.owner?.name || '',
              mid: arc.author?.mid ?? details.owner?.mid,
              pic: arc.pic || details.pic,
              duration: arc.duration ?? firstPage.duration ?? 0,
            }, firstPage.page ?? 1, firstPage.cid ?? ep.cid)
          })
          name = (details.ugc_season?.title || details.title || '导入的合集').slice(0, 40)
        } else if (pages.length > 1) {
          // 多P视频：每P用单P的 part / duration / first_frame，绝不能写总标题或总时长
          tracks = pages.map((pg) => toTrack({
            ...details,
            bvid: resolved.bvid,
            cid: pg.cid,
            title: pg.part || details.title,
            duration: pg.duration ?? 0,
            pic: pg.first_frame || details.pic,
          }, pg.page, pg.cid))
          name = details.title?.slice(0, 40) || '导入的视频'
        } else {
          // 单P兜底：标题也优先用分P名，不能用总标题（否则第一P显示成合集总标题）
          tracks = [toTrack({
            ...details, bvid: resolved.bvid,
            title: pages[0]?.part || details.title,
            duration: pages[0]?.duration ?? details.duration,
            pic: pages[0]?.first_frame || details.pic,
          }, pages[0]?.page ?? 1, pages[0]?.cid ?? details.cid)]
          name = details.title?.slice(0, 40) || '导入的视频'
        }
      } else if (resolved.type === 'favorite' && resolved.favoriteId) {
        const res = await biliApi.favoriteContents(resolved.favoriteId, 1)
        tracks = (res.medias ?? []).map((m: any) => toTrack(m))
        name = res.info?.title || '导入的收藏夹'
        const pageCount = Math.min(res.info?.media_count ?? 0, 200)
        for (let pn = 2; pn <= Math.ceil(pageCount / 40); pn++) {
          const more = await biliApi.favoriteContents(resolved.favoriteId, pn).catch(() => null)
          if (!more?.medias) break
          tracks.push(...more.medias.map((m: any) => toTrack(m)))
        }
      } else if (resolved.type === 'collection' && resolved.collectionId) {
        const res = await biliApi.collectionContents(resolved.collectionId)
        const medias = res?.medias ?? res?.archives ?? []
        tracks = medias.map((m: any) => toTrack(m))
        name = res?.info?.title || '导入的合集'
      }
      if (!tracks.length) throw new Error('该链接中没有可导入的曲目')
      // 歌单最多 999 首（B 站上限），导入时只取前 999 首
      tracks = tracks.slice(0, 999)
      saveImportedPlaylist(tracks, name, 'bilibili', `已导入 ${tracks.length} 首到「${name}」`)
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setLoading(false)
      setImportProgress(null)
      setQqProgressMinimized(false)
    }
  }

  /** QQ 导入确认工作台：左侧曲目列表 + 右侧固定搜选面板，选中即按歌名搜 B 站 */
  const renderQQReview = () => {
    if (!qqReview) return null
    const total = qqReview.items.length
    const matched = qqReview.items.filter((item) => item.track).length
    const percent = total ? Math.round((matched / total) * 100) : 0
    const currentIndex = qqSelectedIndex ?? 0
    const current = qqReview.items[currentIndex] ?? null
    const closeReview = () => {
      qqSearchSeqRef.current++
      setQqReview(null)
      setQqSelectedIndex(null)
      setQqResults([])
      setQqSearching(false)
    }
    return (
      <div className="modal-overlay" onClick={closeReview}>
        <div className="modal qq-review-modal" onClick={(e) => e.stopPropagation()}>
          <div className="qq-review-head">
            <div className="qq-review-head-icon"><Music2 size={20} /></div>
            <div className="qq-review-head-main">
              <h2>QQ 音乐歌单导入</h2>
              <p>「{qqReview.name}」· 共 {total} 首 · 已按 QQ 歌名预匹配，可逐首改选 B 站音源</p>
            </div>
            <div className="qq-review-stats">
              <div className="qq-review-stat"><strong>{matched}</strong><span>已匹配</span></div>
              <div className="qq-review-stat"><strong>{total - matched}</strong><span>待匹配</span></div>
            </div>
            <button className="btn ghost small" title="关闭" onClick={closeReview}><X size={16} /></button>
          </div>
          <div className="qq-review-progress"><div style={{ width: `${percent}%` }} /></div>

          <div className="qq-review-workspace">
            <div className="qq-review-left">
              <div className="qq-review-col-head"><span>QQ 音乐曲目</span><span>{total} 首</span></div>
              <div className="qq-track-list">
                {qqReview.items.map((item, index) => (
                  <button
                    className={`qq-track-item ${currentIndex === index ? 'active' : ''} ${item.track ? 'matched' : 'unmatched'}`}
                    key={`${item.qq.songId}-${index}`}
                    onClick={() => selectQQRow(index, item.qq.title)}
                  >
                    <span className="qq-track-index">{String(index + 1).padStart(2, '0')}</span>
                    <CoverImage src={item.qq.cover} alt="" className="qq-track-cover" />
                    <span className="qq-track-text">
                      <span className="qq-track-title">{item.qq.title}</span>
                      <span className="qq-track-artist">{item.qq.artist || '未知歌手'}</span>
                      <span className="qq-track-bili">
                        {item.track
                          ? `${item.matchedBy === 'manual' ? '手动' : '自动'} · ${item.track.title}`
                          : '未匹配 B 站音源'}
                      </span>
                    </span>
                    {item.track
                      ? <CheckCircle2 size={14} className="qq-track-ok" />
                      : <AlertCircle size={14} className="qq-track-warn" />}
                  </button>
                ))}
              </div>
            </div>

            <div className="qq-review-right">
              {current ? (
                <>
                  <div className="qq-detail-head">
                    <CoverImage src={current.qq.cover} alt="" className="qq-detail-cover" />
                    <div className="qq-detail-info">
                      <strong>{current.qq.title}</strong>
                      <span>{current.qq.artist || '未知歌手'}</span>
                    </div>
                    {current.track && (
                      <button className="btn ghost small" title="移除该音源" onClick={() => {
                        const items = qqReview.items.slice()
                        items[currentIndex] = { ...current, track: null, matchedBy: undefined }
                        setQqReview({ ...qqReview, items })
                      }}>移除</button>
                    )}
                  </div>
                  <div className="qq-detail-current">
                    <span className="qq-detail-label">当前 B 站音源</span>
                    {current.track ? (
                      <div className="qq-current-track">
                        <span className={`qq-review-badge ${current.matchedBy === 'manual' ? 'manual' : ''}`}>
                          {current.matchedBy === 'manual' ? '手动选择' : '自动匹配'}
                        </span>
                        <span>{current.track.title} · {current.track.artist || '未知歌手'}</span>
                      </div>
                    ) : (
                      <span className="qq-review-missing"><AlertCircle size={12} /> 未匹配，在下方搜索结果里点「选用」</span>
                    )}
                  </div>
                  <div className="qq-detail-search">
                    <div className="qq-search-box">
                      <Search size={14} />
                      <input value={qqKeyword}
                        onChange={(e) => setQqKeyword(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && searchQQMatches(qqKeyword)}
                        placeholder="按歌名搜索 B 站视频" />
                      <button className="btn primary small" onClick={() => searchQQMatches(qqKeyword)}
                        disabled={qqSearching}>
                        {qqSearching ? <Loader2 size={13} className="spin" /> : <Search size={13} />} 搜索
                      </button>
                    </div>
                    {qqSearching && (
                      <div className="qq-manual-tip"><Loader2 size={12} className="spin" /> 正在搜索「{qqKeyword}」…</div>
                    )}
                    <div className="qq-result-list">
                      {qqResults.map((video) => (
                        <button className="qq-result-item" key={video.bvid}
                          onClick={() => pickQQVideo(currentIndex, video)}>
                          <CoverImage src={normalizeCover(video.pic)} alt="" className="qq-result-thumb" />
                          <span className="qq-result-text">
                            <span className="qq-result-title">{stripHtml(video.title)}</span>
                            <span className="qq-result-meta">{video.author} · {video.duration}</span>
                          </span>
                          <span className="qq-result-pick">选用</span>
                        </button>
                      ))}
                      {!qqSearching && !qqResults.length && (
                        <div className="qq-manual-empty">没有找到结果，可修改歌名关键词后再搜</div>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <div className="qq-detail-empty">从左侧选择一首歌开始匹配</div>
              )}
            </div>
          </div>

          <div className="qq-review-footer">
            <span className="qq-review-summary">
              <CheckCircle2 size={14} /> 已选 <strong>{matched}</strong> / {total} 首
            </span>
            <div style={{ flex: 1 }} />
            <button className="btn ghost" onClick={closeReview}>取消导入</button>
            <button className="btn primary" onClick={saveQQReview} disabled={loading || !matched}>
              {loading ? <Loader2 size={15} className="spin" /> : <><Check size={15} /> 保存到歌单</>}
            </button>
          </div>
        </div>
      </div>
    )
  }

  /** QQ 导入进度窗：没有关闭入口，只能缩小成角落小条，导入完成后自动消失 */
  const renderQQImportProgress = () => {
    if (!importProgress) return null
    const { total, done, matched, failed, status } = importProgress
    const percent = total ? Math.round((done / total) * 100) : 0
    if (qqProgressMinimized) {
      return (
        <button className="qq-import-mini" title="展开导入进度"
          onClick={() => setQqProgressMinimized(false)}>
          <Loader2 size={14} className="spin" />
          <span>正在导入 {done}/{total}</span>
          <span className="qq-import-mini-expand">展开</span>
        </button>
      )
    }
    return (
      <div className="qq-import-float">
        <div className="qq-import-float-head">
          <div className="qq-import-float-icon"><Loader2 size={16} className="spin" /></div>
          <div className="qq-import-float-title">
            <strong>正在导入 QQ 音乐歌单</strong>
            <span>按歌名逐曲搜索 B 站音源，完成后进入确认</span>
          </div>
          <button className="btn ghost small" title="缩小" onClick={() => setQqProgressMinimized(true)}>
            <Minus size={16} />
          </button>
        </div>
        <div className="qq-import-float-bar"><div style={{ width: `${percent}%` }} /></div>
        <div className="qq-import-float-stats">
          <div><strong>{done}</strong><span>/ {total} 首</span></div>
          <div><strong>{matched}</strong><span>已匹配</span></div>
          <div><strong>{failed}</strong><span>未找到</span></div>
        </div>
        <div className="qq-import-float-foot">
          <span>{status || '正在处理…'}</span>
          <button className="btn ghost small" onClick={() => qqApi.cancelImport()}>取消导入</button>
        </div>
      </div>
    )
  }

  const renderDialogs = () => {
    if (!dialog) return null
    if (dialog.type === 'create') {
      return (
        <PromptDialog title="新建歌单" label="给歌单起个名字" confirmText="创建"
          onConfirm={doCreatePlaylist} onCancel={() => setDialog(null)} />
      )
    }
    if (dialog.type === 'rename') {
      return (
        <PromptDialog title="重命名歌单" initialValue={dialog.playlist.name} confirmText="保存"
          onConfirm={(name) => doRenamePlaylist(dialog.playlist, name)} onCancel={() => setDialog(null)} />
      )
    }
    return (
      <ConfirmDialog title="删除歌单"
        message={`确定删除「${dialog.playlist.name}」吗？歌单内的 ${dialog.playlist.tracks.length} 首曲目也会一并移除，此操作不可恢复。`}
        confirmText="删除" danger onConfirm={() => doDeletePlaylist(dialog.playlist)} onCancel={() => setDialog(null)} />
    )
  }

  const renderTrackRows = () => (
    <TrackCollectionList
      tracks={biliItems.map((item) => toTrack(item))}
      onPlayTracks={onPlayTracks}
      onAddToPlaylist={onAddToPlaylist}
      onAddTracksToPlaylist={onAddTracksToPlaylist}
      onAddToQueue={onAddToQueue}
    />
  )

  /** 批量面板：每个分组一行（勾选=整组全选），合集的每一P作为独立单曲可单独勾选 */
  const renderBatchPanel = () => (
    <div className="batch-panel">
      <div className="batch-toolbar">
        <div className="batch-hint"><ListChecks size={14} /> 勾选合集即选中其全部P，也可单独勾选某一P</div>
        <span className="batch-count">已选 {batchTracks.length} 首</span>
        <button className="btn primary small" onClick={batchPlay} disabled={!batchTracks.length}>
          <Play size={13} fill="currentColor" /> 批量播放
        </button>
        <button className="btn ghost small" onClick={batchAddQueue} disabled={!batchTracks.length}>
          <ListPlus size={13} /> 加入播放列表
        </button>
        <button className="btn ghost small" onClick={batchAddPlaylist} disabled={!batchTracks.length}>
          <Plus size={13} /> 加入歌单
        </button>
        <button className="btn ghost small"
          onClick={() => setBatchSelected(new Set(batchEntries.flatMap((e) => e.tracks.map((t) => t.id))))}>
          全选
        </button>
        <button className="btn ghost small" onClick={() => setBatchSelected(new Set())}>清空</button>
      </div>
      <div className="batch-group-list">
        {batchEntries.map((entry) => {
          const ids = entry.tracks.map((t) => t.id)
          const allChecked = ids.length > 0 && ids.every((id) => batchSelected.has(id))
          return (
            <div className="batch-group" key={entry.key}>
              <label className="batch-group-head">
                <input type="checkbox" checked={allChecked}
                  onChange={(e) => toggleBatchGroup(ids, e.target.checked)} />
                <Music2 size={14} />
                <span className="batch-group-title" title={entry.title}>{entry.title}</span>
                <span className="batch-group-count">{entry.tracks.length} 首</span>
              </label>
              {entry.tracks.length > 1 && (
                <div className="batch-sub-list">
                  {entry.tracks.map((t) => (
                    <label className="batch-sub-item" key={t.id}>
                      <input type="checkbox" checked={batchSelected.has(t.id)}
                        onChange={() => toggleBatchOne(t.id)} />
                      <span className="batch-sub-index">P{t.page ?? 1}</span>
                      <span className="batch-sub-title" title={t.title}>{t.title}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )
        })}
        {!batchEntries.length && <div className="empty-state"><Music2 size={36} /><p>暂无可批量操作的歌曲</p></div>}
      </div>
    </div>
  )

  const toggleDraft = (id: number) => {
    const next = new Set(draftIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setDraftIds(next)
    setDirty(true)
  }

  const saveVisibleGroups = () => {
    setSavedIds(new Set(draftIds))
    setDirty(false)
    setPickerOpen(false)
    setActiveGroup(null)
    setBiliItems([])
    if (syncSource) {
      persistUi({ visibleGroups: { ...uiConfigRef.current.visibleGroups, [syncSource]: [...draftIds] } })
    }
    showToast(`已保存：展示 ${draftIds.size} 个${groupLabel}，其余已隐藏`, 'success')
  }

  const openGroup = (g: BiliGroup) => {
    setActiveGroup(g)
    setPickerOpen(false)
    setBiliItems([])
    setBatchMode(false)
    setBatchSelected(new Set())
  }

  /** 把一个 B 站条目展开为单曲列表：合集按每P拆开（需求5），单曲保持原样 */
  const expandItem = async (item: any): Promise<Track[]> => {
    const base = toTrack(item)
    const pages = await biliApi.pageList(base.bvid).catch(() => [] as any[])
    if (pages.length <= 1) return [base]
    return pages.map((pg: any) => ({
      ...base,
      id: `${base.bvid}:${pg.cid}`,
      bvid: base.bvid,
      cid: pg.cid,
      title: pg.part || base.title,
      duration: pg.duration || base.duration,
      cover: pg.first_frame ? normalizeCover(pg.first_frame) : base.cover,
      page: pg.page,
    }))
  }

  /** 详情页「播放全部」：整个分组展开为单曲并从头播放 */
  const playGroupAll = async () => {
    if (!biliItems.length) return
    const list = (await Promise.all(biliItems.map(expandItem))).flat()
    if (!list.length) { showToast('该分组暂无歌曲', 'info'); return }
    onPlayTracks(list, 0)
  }

  /** 进入批量模式：预展开所有条目的每一P */
  const enterBatchMode = async () => {
    setBatchSelected(new Set())
    setBatchLoading(true)
    setBatchMode(true)
    try {
      const entries = await Promise.all(biliItems.map(async (item) => {
        const base = toTrack(item)
        const tracks = await expandItem(item)
        return { key: base.bvid, title: base.title, tracks }
      }))
      setBatchEntries(entries)
    } finally {
      setBatchLoading(false)
    }
  }

  const exitBatchMode = () => {
    setBatchMode(false)
    setBatchSelected(new Set())
  }

  /** 勾选/取消整个合集行（含其全部P） */
  const toggleBatchGroup = (ids: string[], checked: boolean) => {
    setBatchSelected((prev) => {
      const next = new Set(prev)
      ids.forEach((id) => (checked ? next.add(id) : next.delete(id)))
      return next
    })
  }

  /** 勾选/取消单个P */
  const toggleBatchOne = (id: string) => {
    setBatchSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** 当前选中的单曲（合集已展开为每P） */
  const batchTracks = batchEntries
    .flatMap((e) => e.tracks)
    .filter((t) => batchSelected.has(t.id))

  const batchPlay = () => {
    if (!batchTracks.length) { showToast('请先勾选歌曲', 'info'); return }
    onPlayTracks(batchTracks, 0)
    exitBatchMode()
  }

  const batchAddQueue = () => {
    if (!batchTracks.length) { showToast('请先勾选歌曲', 'info'); return }
    appendToContext(batchTracks)
    showToast(`已把 ${batchTracks.length} 首加入播放列表`, 'success')
    exitBatchMode()
  }

  const batchAddPlaylist = () => {
    if (!batchTracks.length) { showToast('请先勾选歌曲', 'info'); return }
    onAddTracksToPlaylist(batchTracks)
  }

  /** 分组卡片网格：可勾选是否展示，点卡片主体可展开查看内容 */
  const renderGroupPicker = () => {
    // 编辑模式显示全部（才能勾选未选中的）；浏览模式只显示已保存展示的
    const visible = pickerOpen ? groups : groups.filter((g) => savedIds.has(g.id))
    // 收藏/订阅直连 B 站 API 且不落库：离线/未登录时无本地数据可退，明确告知用户
    if (biliLoadFailed && !groups.length) {
      return (
        <div className="empty-state">
          <AlertCircle size={40} />
          <p>无法加载{groupLabel}列表</p>
          <p className="desc">「{pageTitle}」不保存在本地，需要联网并登录 B 站才能显示；离线时此处会为空。</p>
        </div>
      )
    }
    return (
        <>
          {pickerOpen && (
              <div className="group-pick-toolbar">
                <div className="group-pick-hint">
                  <SlidersHorizontal size={14} />
                  勾选要展示的{groupLabel}，点「保存并展示」生效；点卡片可展开查看内容
                </div>
                <div className="group-pick-actions">
                  <button className="btn ghost small" onClick={() => { setDraftIds(new Set(groups.map((g) => g.id))); setDirty(true) }}>全选</button>
                  <button className="btn ghost small" onClick={() => { setDraftIds(new Set()); setDirty(true) }}>清空</button>
                  <span className="group-pick-count">已选 {draftIds.size} / {groups.length}</span>
                  <button className="btn ghost small" onClick={() => { setPickerOpen(false); setDraftIds(new Set(savedIds)); setDirty(false) }}>取消</button>
                  <button className={`btn small ${dirty ? 'primary' : 'ghost'}`} onClick={saveVisibleGroups}>
                    {dirty ? <Save size={13} /> : <Check size={13} />} 保存并展示
                  </button>
                </div>
              </div>
          )}
          <div className="group-grid group-pick-grid">
            {visible.map((g) => (
                <div key={g.id} className={`group-card group-pick-card ${pickerOpen && draftIds.has(g.id) ? 'checked' : ''}`}>
                  {pickerOpen && (
                      <button
                          className="group-pick-check"
                          title={draftIds.has(g.id) ? '取消展示' : '展示该' + groupLabel}
                          onClick={() => toggleDraft(g.id)}
                      >
                        {draftIds.has(g.id) && <Check size={13} />}
                      </button>
                  )}
                  <button className="group-pick-main" onClick={() => openGroup(g)} title={`展开「${g.name}」`}>
                    <div className="group-card-cover">
                      {g.cover ? (
                          <CoverImage
                              src={g.cover.startsWith('https://') ? g.cover : `https://${g.cover.replace(/^https?:\/\//, '')}`}
                              alt=""
                          />
                      ) : (
                          <FolderPlus size={28} strokeWidth={1.3} />
                      )}
                    </div>
                    <div className="group-card-name" title={g.name}>
                      {g.name.length > 9 ? `${g.name.slice(0, 9)}...` : g.name}
                    </div>
                    <div className="group-card-count">{g.count} 项</div>
                  </button>
                </div>
            ))}
          </div>
          {!visible.length && !loading && (
              <div className="empty-state">
                <Music2 size={40} />
                <p>{pickerOpen
                    ? `暂无${groupLabel}，登录后可以查看你的 B 站数据`
                    : `还没有展示的${groupLabel}，点右上角「${pickerLabel}」勾选`}</p>
              </div>
          )}
        </>
    )
  }


  // ==================== B 站数据源视图（我的收藏 / 订阅合集逻辑完全一致） ====================
  if (syncSource) {
    return (
      <div className="page">
        <div className="page-fixed">
          <div className="page-header">
            <div>
              <h1 className="page-title">{grouped ? pageTitle : (biliTitle || '加载中…')}</h1>
              <p className="page-subtitle">
                {grouped
                    ? `来自 B 站 · 共 ${groups.length} 个${groupLabel} · 已展示 ${savedIds.size} 个${pickerOpen ? ` · 草稿 ${draftIds.size} 个` : ''}`
                    : `来自 B 站 · 共 ${biliItems.length} 项`}
              </p>

            </div>
            <div className="page-header-actions">
              {grouped && (
                  <button className={`btn ${pickerOpen ? 'primary' : 'ghost'}`}
                          onClick={() => {
                            if (!pickerOpen) setDraftIds(new Set(savedIds))  // 进入编辑：以已保存的为准
                            setPickerOpen(!pickerOpen)
                            setActiveGroup(null)
                            setBiliItems([])
                          }}>
                    <SlidersHorizontal size={15} /> {pickerLabel}
                    <span className="btn-badge">{savedIds.size}</span>
                  </button>
              )}
              {!pickerOpen && biliItems.length > 0 && (
                <button className="btn primary" onClick={syncToLocal} disabled={loading}>
                  <FolderPlus size={16} /> 同步到本地歌单
                </button>
              )}
            </div>
          </div>

          {grouped && activeGroup && (
            <div className="group-detail-bar">
              <button className="btn ghost small"
                onClick={() => { setActiveGroup(null); setBiliItems([]); setBiliTitle(pageTitle); exitBatchMode() }}>
                <ChevronLeft size={14} /> 返回已选{groupLabel}
              </button>
              <div className="group-detail-actions">
                <button className="btn primary small" onClick={() => void playGroupAll()} disabled={!biliItems.length || batchMode}>
                  <Play size={14} fill="currentColor" /> 播放全部
                </button>
                <button className={`btn small ${batchMode ? 'primary' : 'ghost'}`}
                  onClick={() => (batchMode ? exitBatchMode() : void enterBatchMode())}
                  disabled={!biliItems.length}>
                  <ListChecks size={14} /> {batchMode ? '退出批量' : '批量操作'}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="page-scroll">
          {grouped && !activeGroup  ? (
            loading ? <div className="spinner" /> : renderGroupPicker()
          ) : batchMode ? (
            batchLoading ? <div className="spinner" /> : renderBatchPanel()
          ) : loading ? (
            <div className="spinner" />
          ) : biliItems.length ? (
            renderTrackRows()
          ) : (
            <div className="empty-state">
              {biliLoadFailed ? <AlertCircle size={40} /> : <Music2 size={40} />}
              <p>{biliLoadFailed
                ? '加载失败：该页面不保存在本地，需联网并登录 B 站'
                : grouped
                  ? `点击右上角「${pickerLabel}」，勾选并保存后即可展示内容`
                  : '暂无内容，登录后可以查看你的 B 站数据'}</p>
              {biliLoadFailed && <p className="desc">离线时「我的收藏 / 订阅合集」无法显示，请检查网络或登录状态。</p>}
            </div>
          )}
        </div>
        {renderDialogs()}
      </div>
    )
  }

  // ==================== 我的歌单：左侧歌单列表（三点菜单 / 拖拽排序） + 右侧歌曲列表 ====================
  const filteredTracks = selected
    ? selected.tracks.filter((t) => {
        const q = trackFilter.trim().toLowerCase()
        return !q || stripHtml(t.title).toLowerCase().includes(q) || stripHtml(t.artist).toLowerCase().includes(q)
      })
    : []

  /** 从当前歌单移除单曲（右键「移除」） */
  const removeTrackFromPlaylist = (track: Track) => {
    if (!selected) return
    setPlaylists(playlists.map((p) =>
      p.id === selected.id
        ? { ...p, tracks: p.tracks.filter((t) => t.id !== track.id), updatedAt: Date.now() }
        : p,
    ))
    showToast(`已从「${selected.name}」移除`, 'success')
  }

  /** 拖动调整歌单内曲目顺序：按 id 定位，搜索过滤时也能正确映射回完整列表 */
  const reorderPlaylistTracks = (sourceId: string, targetId: string) => {
    if (!selected || sourceId === targetId) return
    const tracks = [...selected.tracks]
    const from = tracks.findIndex((t) => t.id === sourceId)
    const to = tracks.findIndex((t) => t.id === targetId)
    if (from < 0 || to < 0) return
    const [moved] = tracks.splice(from, 1)
    tracks.splice(to, 0, moved)
    setPlaylists(playlists.map((p) =>
      p.id === selected.id ? { ...p, tracks, updatedAt: Date.now() } : p,
    ))
  }

  /** 右键「清除匹配」：清掉 match_* 并即时回退到 B 站原始标题，歌手置空 */
  const clearTrackMeta = (track: Track) => {
    metaApi.clear(track.id)
      .then(async () => {
        setTrackMetaOverride(track.id, null)
        // 重新从 SQLite 读取歌单：无匹配时回退 B 站原始标题，歌手保持为空
        try {
          const fresh = await storeApi.getPlaylists()
          setPlaylists(fresh)
        } catch {
          // 读取失败时至少清掉前端覆盖，显示原始 track 字段
        }
        showToast('已清除匹配，恢复 B 站原始信息', 'success')
      })
      .catch((e) => showToast(toFriendlyError(e), 'error'))
  }

  /** 当前批量勾选的单曲 */
  const plBatchTracks = plBatchMode && selected
    ? selected.tracks.filter((t) => plBatchSelected.has(t.id))
    : []

  const togglePlBatchOne = (id: string) => {
    setPlBatchSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const exitPlBatchMode = () => {
    setPlBatchMode(false)
    setPlBatchSelected(new Set())
  }

  const plBatchPlay = () => {
    if (!plBatchTracks.length) { showToast('请先勾选歌曲', 'info'); return }
    onPlayTracks(plBatchTracks, 0)
    exitPlBatchMode()
  }

  const plBatchAddQueue = () => {
    if (!plBatchTracks.length) { showToast('请先勾选歌曲', 'info'); return }
    appendToContext(plBatchTracks)
    showToast(`已把 ${plBatchTracks.length} 首加入播放列表`, 'success')
    exitPlBatchMode()
  }

  /** 批量移除：从当前歌单删掉勾选的曲目 */
  const plBatchRemove = () => {
    if (!plBatchTracks.length || !selected) { showToast('请先勾选歌曲', 'info'); return }
    const ids = new Set(plBatchTracks.map((t) => t.id))
    setPlaylists(playlists.map((p) =>
      p.id === selected.id
        ? { ...p, tracks: p.tracks.filter((t) => !ids.has(t.id)), updatedAt: Date.now() }
        : p,
    ))
    showToast(`已从「${selected.name}」移除 ${ids.size} 首`, 'success')
    exitPlBatchMode()
  }

  /** 播放全部：以整个歌单替换播放上下文，从第一首开始（不受搜索过滤影响） */
  const playAllInPlaylist = () => {
    if (!selected?.tracks.length) { showToast('歌单里还没有歌曲', 'info'); return }
    exitPlBatchMode()
    onPlayTracks(selected.tracks, 0)
  }

  /** 我的歌单批量模式：勾选歌曲后批量播放 / 加入播放列表 / 移除 */
  const renderPlaylistBatch = () => (
    <div className="pl-batch-panel">
      <div className="pl-batch-toolbar">
        <div className="batch-hint"><ListChecks size={14} /> 勾选要操作的歌曲</div>
        <span className="batch-count">已选 {plBatchTracks.length} 首</span>
        <button className="btn primary small" onClick={plBatchPlay} disabled={!plBatchTracks.length}>
          <Play size={13} fill="currentColor" /> 批量播放
        </button>
        <button className="btn ghost small" onClick={plBatchAddQueue} disabled={!plBatchTracks.length}>
          <ListPlus size={13} /> 加入播放列表
        </button>
        <button className="btn ghost small" onClick={plBatchRemove} disabled={!plBatchTracks.length}>
          <Trash2 size={13} /> 批量移除
        </button>
        <button className="btn ghost small"
          onClick={() => setPlBatchSelected(new Set(selected?.tracks.map((t) => t.id) ?? []))}>
          全选
        </button>
        <button className="btn ghost small" onClick={() => setPlBatchSelected(new Set())}>清空</button>
      </div>
      <div className="pl-batch-list">
        {selected?.tracks.map((t) => (
          <label className="pl-batch-item" key={t.id}>
            <input type="checkbox" checked={plBatchSelected.has(t.id)}
              onChange={() => togglePlBatchOne(t.id)} />
            <span className="pl-batch-title" title={stripHtml(t.title)}>{stripHtml(t.title)}</span>
            <span className="pl-batch-artist">{stripHtml(t.artist)}</span>
          </label>
        ))}
        {!selected?.tracks.length && <div className="empty-state"><Music2 size={36} /><p>歌单里还没有歌曲</p></div>}
      </div>
    </div>
  )

  return (
    <div className="page library-page">
      <div className="my-playlists">
        {/* ========== 左侧：歌单列表 ========== */}
        <aside className="playlist-side">
          <div className="my-playlists-head">
            <h1 className="my-playlists-title">我的歌单</h1>
            <div className="my-playlists-actions">
              <button title="新建歌单" onClick={() => setDialog({ type: 'create' })}><Plus size={16} /></button>
              <button title="导入 B 站 / QQ 音乐歌单链接" onClick={() => setShowImport(!showImport)}><Link2 size={16} /></button>
            </div>
          </div>

          <div className="playlist-simple-list">
            {playlists.map((p, index) => (
              <div
                key={p.id}
                className={[
                  'playlist-simple-item',
                  selectedId === p.id ? 'active' : '',
                  dragOverId === p.id ? 'drag-over' : '',
                  dragId === p.id ? 'dragging' : '',
                ].filter(Boolean).join(' ')}
                draggable
                onDragStart={() => setDragId(p.id)}
                onDragEnter={() => setDragOverId(p.id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); handleDrop(p.id) }}
                onDragEnd={() => { setDragId(null); setDragOverId(null) }}
              >
                <span className="playlist-drag-handle" title="拖动调整顺序"><GripVertical size={14} /></span>
                <button className="playlist-simple-name" onClick={() => selectPlaylist(p.id)} title={p.name}>
                  <Music2 size={14} />
                  <span>{p.name}</span>
                </button>
                <span className="playlist-simple-count">{p.tracks.length}</span>

                <div className="playlist-more-wrap">
                  <button
                    className="playlist-more-btn"
                    title="更多操作"
                    onClick={(e) => { e.stopPropagation(); setMenuId(menuId === p.id ? null : p.id) }}
                  >
                    <MoreHorizontal size={16} />
                  </button>
                  {menuId === p.id && (
                    <div className="playlist-more-menu" onClick={(e) => e.stopPropagation()}>
                      <button onClick={() => shiftPlaylist(index, -1)} disabled={index === 0}>
                        <ArrowUp size={13} /> 上移
                      </button>
                      <button onClick={() => shiftPlaylist(index, 1)} disabled={index === playlists.length - 1}>
                        <ArrowDown size={13} /> 下移
                      </button>
                      <button onClick={() => { setMenuId(null); setDialog({ type: 'rename', playlist: p }) }}>
                        <Pencil size={13} /> 重命名
                      </button>
                      <button className="danger" onClick={() => { setMenuId(null); setDialog({ type: 'delete', playlist: p }) }}>
                        <Trash2 size={13} /> 删除
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
            {!playlists.length && <div className="library-side-empty">还没有歌单，点右上角 + 新建</div>}
          </div>

          {showImport && (
            <div className="library-import">
              <div className="library-import-title"><Link2 size={13} /> 从链接导入歌单</div>
              <div className="library-import-row">
                <input className="input" value={importUrl}
                  onChange={(e) => setImportUrl(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && importExternalPlaylist()}
                  placeholder="粘贴 B 站视频 / QQ 音乐歌单链接" />
                <button className="btn primary small" onClick={importExternalPlaylist} disabled={loading}>
                  {loading ? <Loader2 size={14} className="spin" /> : '导入'}
                </button>
              </div>
              <div className="library-import-hint">支持 B 站视频 / 收藏夹 / 合集，或 QQ 音乐歌单链接</div>
            </div>
          )}
        </aside>

        {/* ========== 右侧：歌曲列表 ========== */}
        <section className="playlist-main">
          {selected ? (
            <>
              <div className="playlist-simple-bar">
                <div>
                  <h2>{selected.name}</h2>
                  <span>{selected.tracks.length} 首 · {selected.source === 'bilibili' ? '来自 B 站' : selected.source === 'qq' ? '来自 QQ 音乐' : '我创建的'}</span>
                </div>
                <div className="playlist-simple-tools">
                  <button className="btn primary small" onClick={playAllInPlaylist}
                    disabled={!selected.tracks.length}>
                    <Play size={14} fill="currentColor" /> 播放全部
                  </button>
                  <div className="playlist-search-wrap">
                    <Search size={14} />
                    <input value={trackFilter} onChange={(e) => setTrackFilter(e.target.value)}
                      placeholder="搜索歌单内的歌曲" />
                  </div>
                  <button className={`btn small ${plBatchMode ? 'primary' : 'ghost'}`}
                    onClick={() => (plBatchMode ? exitPlBatchMode() : setPlBatchMode(true))}
                    disabled={!selected.tracks.length}>
                    <ListChecks size={14} /> {plBatchMode ? '退出批量' : '批量'}
                  </button>
                </div>
              </div>
              {plBatchMode ? (
                <div className="playlist-simple-tracks" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                  {renderPlaylistBatch()}
                </div>
              ) : (
                <div className="playlist-simple-tracks">
                  {filteredTracks.length ? (
                    <TrackCollectionList
                      tracks={filteredTracks}
                      onPlayTracks={onPlayTracks}
                      onAddToPlaylist={onAddToPlaylist}
                      onAddTracksToPlaylist={onAddTracksToPlaylist}
                      onAddToQueue={onAddToQueue}
                      onRemoveTrack={removeTrackFromPlaylist}
                      onShowMatchDetail={setDetailTrack}
                      onClearMeta={clearTrackMeta}
                      onReorderTracks={reorderPlaylistTracks}
                      singleOnly
                    />
                  ) : (
                    <div className="empty-state">
                      <Music2 size={40} />
                      <p>{trackFilter.trim() ? '没有找到匹配的歌曲' : '歌单里还没有歌曲'}</p>
                      {!trackFilter.trim() && (
                        <button className="btn ghost small" style={{ marginTop: 12 }}
                          onClick={() => setShowImport(true)}>
                          <Link2 size={14} /> 导入 B 站歌单链接
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="empty-state">
              <FolderOpen size={40} />
              <p>从左侧选择一个歌单，或新建歌单开始</p>
            </div>
          )}
        </section>
      </div>
      {renderDialogs()}
      {renderQQReview()}
      {renderQQImportProgress()}
      {detailTrack && (
        <MatchDetailModal
          track={detailTrack}
          onClose={() => setDetailTrack(null)}
          onChanged={async () => {
            try { setPlaylists(await storeApi.getPlaylists()) } catch { /* ignore */ }
          }}
        />
      )}
    </div>
  )
}
