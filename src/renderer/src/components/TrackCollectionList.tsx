/**
 * @file TrackCollectionList.tsx
 * @description 可展开曲目列表：合集分 P 展开、双击播放、右键菜单（加入队列 / 歌单、打开源视频、移除、匹配详情等）及歌单内拖拽排序。
 * @dependencies react, lucide-react, ../../../bridge/ipcClient（biliApi）, ../store（useAppStore）, ../utils（formatTime / normalizeCover / resolveTrackMeta）, ./CoverImage, ../../../bridge/types（Track / VideoPage）
 * @usedBy SearchView.tsx、LibraryView.tsx、ProfileView.tsx
 * @note 双击整行播放、单击合集行仅展开；singleOnly 模式恒按单曲处理；拖拽排序用曲目 id 定位，搜索过滤时不会错位。
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronRight, ChevronDown, Loader2, Play, Plus, ListPlus, Layers3, ExternalLink, Trash2, Eraser, Info, GripVertical } from 'lucide-react'
import { biliApi } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import { formatTime, normalizeCover, resolveTrackMeta } from '../utils'
import { CoverImage } from './CoverImage'
import type { Track, VideoPage } from '../../../bridge/types'

interface TrackCollectionListProps {
  tracks: Track[]
  /** 清空当前播放列表并播放 tracks[index]（合集点单曲时传入整集） */
  onPlayTracks: (tracks: Track[], index: number) => void
  onAddToPlaylist?: (track: Track) => void
  /** 批量加入歌单（合集全部添加到歌单时展开为每P单曲） */
  onAddTracksToPlaylist?: (tracks: Track[]) => void
  onAddToQueue?: (track: Track) => void
  /** 从当前歌单移除该曲目（仅「我的歌单」传入，右键显示「移除」项） */
  onRemoveTrack?: (track: Track) => void
  /** 匹配信息详情（仅「我的歌单」传入，独立入口） */
  onShowMatchDetail?: (track: Track) => void
  onClearMeta?: (track: Track) => void
  /** 拖动调整歌单内曲目顺序（仅「我的歌单」传入） */
  onReorderTracks?: (sourceId: string, targetId: string) => void
  /**
   * 只按单曲处理（「我的歌单」传入）：
   * 歌单里保存的都是「合集中的某一P / 单个视频」，即使源视频是多P也不再当合集。
   * 开启后不探测分P、不显示展开按钮、右键走单曲菜单、点击直接播放。
   */
  singleOnly?: boolean
  /** 主行右侧角标（听歌记录用于显示播放次数） */
  badge?: (track: Track) => string
}

interface ContextMenu {
  x: number
  y: number
  track: Track
  /** 该曲目所属合集的全部曲目（展开后才有） */
  pages: Track[]
  /** 右键对象是合集主行（true）还是单曲 / 某一P（false） */
  isCollection: boolean
}

/** 把视频分P列表转换成可播放的曲目 */
function buildPageTracks(base: Track, pages: VideoPage[]): Track[] {
  const list = pages.length
      ? pages
      : [{ cid: base.cid, page: 1, part: base.title, duration: base.duration } as VideoPage]
  return list.map((pg) => ({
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

/**
 * 可展开的曲目列表：
 * - 合集（多P）：主行点击展开，显示展开按钮
 * - 单曲：无展开按钮，点击直接播放
 * - 展开后点击任意分P：清空当前播放列表、把整个合集加入并从该首开始播放
 * - singleOnly（我的歌单）：每行都是已拆好的单P/单曲，一律按单曲处理
 */
export function TrackCollectionList({
                                      tracks, onPlayTracks, onAddToPlaylist, onAddTracksToPlaylist, onAddToQueue,
                                      onRemoveTrack, onShowMatchDetail, onClearMeta, onReorderTracks,
                                      singleOnly = false, badge,
                                    }: TrackCollectionListProps) {
  const {
    queue, currentIndex, isPlaying, showToast, metaOverrides,
    appendToContext, settings, activeView,
  } = useAppStore()
  const [pagesCache, setPagesCache] = useState<Record<string, VideoPage[]>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<ContextMenu | null>(null)
  const probedRef = useRef<Set<string>>(new Set())
  /** 歌单内曲目拖拽排序：只在传了 onReorderTracks 的视图启用 */
  const [trackDragId, setTrackDragId] = useState<string | null>(null)
  const [trackDragOverId, setTrackDragOverId] = useState<string | null>(null)
  const trackDragIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [menu])

  // 搜索接口不返回分P数，异步探测每个 bvid；结果复用给展开面板，不重复请求
  // 歌单里全是已拆好的单P，不需要探测，也避免把源视频的多P误判成合集
  useEffect(() => {
    if (singleOnly) return
    tracks.forEach((t) => {
      if (probedRef.current.has(t.bvid)) return
      probedRef.current.add(t.bvid)
      biliApi.pageList(t.bvid)
          .then((p) => setPagesCache((prev) => ({ ...prev, [t.bvid]: p })))
          .catch(() => setPagesCache((prev) => ({ ...prev, [t.bvid]: [] })))
    })
  }, [tracks, singleOnly])

  const pageTracks = (track: Track): Track[] => buildPageTracks(track, pagesCache[track.bvid] ?? [])

  // 合集 = 探测到分P数 > 1；歌单模式恒为单曲，不显示展开按钮
  const isCollection = (track: Track) => !singleOnly && (pagesCache[track.bvid]?.length ?? 0) > 1

  const toggleExpand = async (track: Track) => {
    const key = track.bvid
    if (expanded.has(key)) {
      setExpanded((prev) => { const n = new Set(prev); n.delete(key); return n })
      return
    }
    if (!pagesCache[key]) {
      setLoading((prev) => new Set(prev).add(key))
      const pages = await biliApi.pageList(key).catch(() => [] as VideoPage[])
      setPagesCache((prev) => ({ ...prev, [key]: pages }))
      setLoading((prev) => { const n = new Set(prev); n.delete(key); return n })
      if (pages.length <= 1) {
        onPlayTracks(buildPageTracks(track, pages), 0)
        return
      }
    }
    setExpanded((prev) => new Set(prev).add(key))
  }

  const openMenu = (e: React.MouseEvent, track: Track, pages: Track[], isCollection: boolean) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({
      x: Math.min(e.clientX, window.innerWidth - 210),
      y: Math.min(e.clientY, window.innerHeight - 260),
      track,
      pages,
      isCollection,
    })
  }

  const addQueue = (track: Track) => {
    if (onAddToQueue) onAddToQueue(track)
    else showToast('当前页面不支持加入播放列表', 'info')
    setMenu(null)
  }

  const addPlaylist = (track: Track) => {
    if (onAddToPlaylist) onAddToPlaylist(track)
    setMenu(null)
  }

  /** 需求5：合集加入歌单时展开为每P单曲，歌单里只存 1P / 单曲 */
  const addTracksToPlaylist = (tracks: Track[]) => {
    if (onAddTracksToPlaylist) onAddTracksToPlaylist(tracks)
    else if (onAddToPlaylist) tracks.forEach((t) => onAddToPlaylist(t))
    setMenu(null)
  }

  /** 拖动曲目：用 id 定位目标，搜索过滤时也不会错位 */
  const onTrackDragStart = (e: React.DragEvent, id: string) => {
    if (!onReorderTracks) return
    trackDragIdRef.current = id
    setTrackDragId(id)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
  }
  const onTrackDragOver = (e: React.DragEvent, id: string) => {
    if (!onReorderTracks) return
    e.preventDefault()
    setTrackDragOverId((prev) => (prev === id ? prev : id))
  }
  const onTrackDrop = (e: React.DragEvent, targetId: string) => {
    if (!onReorderTracks) return
    e.preventDefault()
    const sourceId = trackDragIdRef.current || e.dataTransfer.getData('text/plain')
    trackDragIdRef.current = null
    setTrackDragId(null)
    setTrackDragOverId(null)
    if (sourceId && sourceId !== targetId) onReorderTracks(sourceId, targetId)
  }
  const onTrackDragEnd = () => {
    trackDragIdRef.current = null
    setTrackDragId(null)
    setTrackDragOverId(null)
  }

  // 打开 B 站源视频：合集/单曲跳 bvid，分P 用 ?p=N 定位到具体分P
  const openSource = (track: Track) => {
    if (!track.bvid) {
      showToast('该曲目没有源视频链接', 'info')
      setMenu(null)
      return
    }
    const base = `https://www.bilibili.com/video/${track.bvid}`
    const url = track.page && track.page > 1 ? `${base}?p=${track.page}` : base
    // 主进程 setWindowOpenHandler 会用系统浏览器安全打开
    window.open(url, '_blank')
    setMenu(null)
  }

  // 行点击：默认用所在整个列表替换上下文并从该曲开始；
  // 搜索页开启「仅添加该歌曲进播放队列」后改为只追加这一首
  const playFromList = (list: Track[], index: number) => {
    const track = list[index]
    if (!track) return
    if (activeView === 'search' && settings.searchSingleOnlyAdd) {
      appendToContext([track])
      showToast(`已加入播放列表：${resolveTrackMeta(track, metaOverrides).title}`, 'success')
      return
    }
    onPlayTracks(list, index)
  }

  if (!tracks.length) return <div className="empty-state">这里还没有歌曲</div>

  return (
      <div className="track-list collection-list">
        {tracks.map((track, index) => {
          const isCurrent = queue[currentIndex]?.id === track.id
          const pages = pageTracks(track)
          const isOpen = expanded.has(track.bvid)
          const isLoading = loading.has(track.bvid)
          const multi = !singleOnly && (pagesCache[track.bvid]?.length ?? 0) > 1
          const collection = isCollection(track)
          const display = resolveTrackMeta(track, metaOverrides)
          // 行内只保留这三项；来源与匹配状态已移到「匹配信息详情」弹窗
          // 注意：.track-row 是 5 列 grid，多渲染一个子元素就会被挤到隐式第二行
          const fields = settings.listFields
          const showField = (k: 'title' | 'artist' | 'duration') => fields?.[k] !== false
          return (
              <div key={`${track.id}-${index}`} className="collection-group">
                <div
                    className={[
                      'track-row', 'collection-row',
                      isCurrent ? 'playing' : '',
                      onReorderTracks ? 'sortable' : '',
                      trackDragId === track.id ? 'dragging' : '',
                      trackDragOverId === track.id ? 'drag-over' : '',
                    ].filter(Boolean).join(' ')}
                    title={onReorderTracks ? '拖动调整顺序；双击播放' : '双击播放 / 切换歌曲；单击仅选中'}
                    draggable={Boolean(onReorderTracks)}
                    onDragStart={(e) => onTrackDragStart(e, track.id)}
                    onDragEnter={(e) => onTrackDragOver(e, track.id)}
                    onDragOver={(e) => onTrackDragOver(e, track.id)}
                    onDrop={(e) => onTrackDrop(e, track.id)}
                    onDragEnd={onTrackDragEnd}
                    onClick={() => { if (collection) void toggleExpand(track) }}
                    onDoubleClick={(e) => { e.stopPropagation(); playFromList(tracks, index) }}
                    onContextMenu={(e) => openMenu(e, track, pages, collection)}
                  >
                  <div className="index" title={onReorderTracks ? '拖动调整顺序' : undefined}>
                    {onReorderTracks && !isCurrent ? <GripVertical size={14} /> : (isCurrent && isPlaying ? '♪' : index + 1)}
                  </div>
                  <CoverImage
                    src={settings.myPlaylistMatchCoverFirst === false
                      ? track.cover
                      : (display.cover || track.cover)}
                    alt="" />
                  <div className="meta">
                    {showField('title') && <div className="title">{display.title}</div>}
                    {showField('artist') && <div className="artist">{display.artist}</div>}
                  </div>
                  {showField('duration') && (
                      <div className="duration">{badge ? badge(track) : (track.duration ? formatTime(track.duration) : '--:--')}</div>
                  )}
                  <div className="actions" onClick={(e) => e.stopPropagation()}>
                    <button title="加入播放列表" onClick={() => addQueue(track)}><ListPlus size={16} /></button>
                    {onAddToPlaylist && (
                        <button title="加入歌单" onClick={() => addPlaylist(track)}><Plus size={16} /></button>
                    )}
                    <button title="播放（从本列表这一首开始）" onClick={() => playFromList(tracks, index)}><Play size={15} /></button>
                    {collection && (
                        <button className="expand-btn" title={isOpen ? '收起歌单' : '展开歌单'} onClick={() => void toggleExpand(track)}>
                          {isLoading ? <Loader2 size={16} className="spin" /> : isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                        </button>
                    )}
                  </div>
                </div>

                {isOpen && multi && (
                    <div className="sub-track-panel">
                      <div className="sub-track-toolbar">
                        <Layers3 size={14} />
                        <span>共 {pages.length} 首 · 双击任意一首会清空播放列表并加入整个歌单</span>
                        <div style={{ flex: 1 }} />
                        <button className="btn ghost small" onClick={() => onPlayTracks(pages, 0)}>
                          <Play size={13} /> 播放整个歌单
                        </button>
                        <button className="btn ghost small" onClick={() => {
                          appendToContext(pages)
                          showToast(`已把 ${pages.length} 首加入播放列表`, 'success')
                        }}>
                          全部加入播放列表
                        </button>
                      </div>
                      <div className="sub-track-list">
                        {pages.map((p, pi) => (
                            <div
                                key={`${p.id}-${pi}`}
                                className="sub-track-row"
                                title="双击播放 / 切换歌曲"
                                onDoubleClick={(e) => { e.stopPropagation(); onPlayTracks(pages, pi) }}
                                onContextMenu={(e) => openMenu(e, p, pages, false)}
                            >
                              <span className="sub-index">P{p.page}</span>
                              <span className="sub-title">{p.title}</span>
                              <span className="sub-duration">{p.duration ? formatTime(p.duration) : '--:--'}</span>
                            </div>
                        ))}
                      </div>
                    </div>
                )}
              </div>
          )
        })}

        {menu && (
            <div
                className="ctx-menu"
                style={{ left: menu.x, top: menu.y }}
                onClick={(e) => e.stopPropagation()}
            >
              <div className="ctx-menu-title">{menu.track.title}</div>
              {menu.isCollection ? (
                  <>
                    <button onClick={() => { onPlayTracks(menu.pages, 0); setMenu(null) }}>
                      <Layers3 size={14} /> 播放歌单
                    </button>
                    <button onClick={() => { appendToContext(menu.pages); showToast(`已把 ${menu.pages.length} 首加入播放列表`, 'success'); setMenu(null) }}>
                      <ListPlus size={14} /> 添加到播放列表
                    </button>
                    <button onClick={() => addTracksToPlaylist(menu.pages)}>
                      <Plus size={14} /> 全部添加到歌单
                    </button>
                    <button onClick={() => openSource(menu.track)}><ExternalLink size={14} /> 打开源视频</button>
                    {onRemoveTrack && (
                        <button className="danger" onClick={() => { onRemoveTrack(menu.track); setMenu(null) }}>
                          <Trash2 size={14} /> 移除
                        </button>
                    )}
                  </>
              ) : (
                  <>
                    <button onClick={() => { onPlayTracks([menu.track], 0); setMenu(null) }}>
                      <Play size={14} /> 播放歌曲
                    </button>
                    <button onClick={() => { addQueue(menu.track); }}><ListPlus size={14} /> 添加到播放列表</button>
                    <button onClick={() => addPlaylist(menu.track)}><Plus size={14} /> 添加到歌单</button>
                    {onShowMatchDetail && (
                      <button onClick={() => { onShowMatchDetail(menu.track); setMenu(null) }}><Info size={14} /> 匹配信息详情</button>
                    )}
                    {onClearMeta && (
                      <button onClick={() => { onClearMeta(menu.track); setMenu(null) }}><Eraser size={14} /> 清除匹配</button>
                    )}
                    <button onClick={() => openSource(menu.track)}><ExternalLink size={14} /> 打开源视频</button>
                    {onRemoveTrack && (
                        <button className="danger" onClick={() => { onRemoveTrack(menu.track); setMenu(null) }}>
                          <Trash2 size={14} /> 移除
                        </button>
                    )}
                  </>
              )}
            </div>
        )}
      </div>
  )
}
