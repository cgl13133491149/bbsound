/**
 * @file App.tsx
 * @description 应用外壳：主题应用、视图路由、全局弹窗（登录 / 队列 / 歌词搜索 / 信息选择 / 确认）与播放记录写入。
 * @dependencies react, lucide-react, ./components（Sidebar / Player / Dialog）, ./overlays（LyricsView / LoginModal / QueueDrawer / LyricsSearchModal / TrackMetaModal）, ./pages（SearchView / LibraryView / ProfileView / SettingsView）, ./store, ./player/useAudio, ./utils, ../../bridge/ipcClient（biliApi / windowApi）, ../../bridge/types
 * @usedBy src/renderer/src/main.tsx（ReactDOM 挂载渲染）
 * @note 歌词页通过 view-underlay 隐藏底层视图而非卸载，以保留进入前的确切位置；全局快捷键经 windowApi.onHotkeyAction 接入。
 */
import { useEffect, useRef, useState } from 'react'
import { Minus, Square, X, Plus, CheckCircle2, AlertCircle, Info } from 'lucide-react'
import { Sidebar } from './components/Sidebar'
import { Player } from './components/Player'
import { LyricsView } from './overlays/LyricsView'
import { LoginModal } from './overlays/LoginModal'
import { QueueDrawer } from './overlays/QueueDrawer'
import { LyricsSearchModal } from './overlays/LyricsSearchModal'
import { TrackMetaModal } from './overlays/TrackMetaModal'
import { ConfirmDialog } from './components/Dialog'
import { SearchView } from './pages/SearchView'
import { LibraryView } from './pages/LibraryView'
import { ProfileView } from './pages/ProfileView'
import { SettingsView } from './pages/SettingsView'
import { useAppStore } from './store'
import { useAudio } from './player/useAudio'
import { uid, resolveTrackMeta } from './utils'
import { biliApi, windowApi } from '../../bridge/ipcClient'
import type { Track, PlayRecord, Playlist } from '../../bridge/types'

/** 需要从 B 站同步数据源的视图集合，用于决定是否展示同步 / 导入入口 */
const BILI_VIEWS = ['favorites', 'collections', 'watchlater', 'following']

/**
 * 曲目身份统一按整数 cid。搜索结果 B 站接口不带 cid，id 形如 bvid:0，
 * 直接用 id 比对会把同一首歌误判成两条；这里与主进程 playlistService.cidOf 同规则。
 */
function cidOfTrack(track: Track): number {
  return Number(track?.cid) || Number(String(track?.id ?? '').split(':').pop()) || 0
}

export default function App() {
  const state = useAppStore()
  const { seek, togglePlay } = useAudio()
  const [showLogin, setShowLogin] = useState(false)
  const [showQueue, setShowQueue] = useState(false)
  const [showLyricsSearch, setShowLyricsSearch] = useState(false)
  const [showTrackMeta, setShowTrackMeta] = useState(false)
  const [showLyrics, setShowLyrics] = useState(false)
  /** 由主进程 nativeTheme 提供的系统明暗状态，供「跟随系统」使用 */
  const [systemDark, setSystemDark] = useState(false)
  const [addTrackTarget, setAddTrackTarget] = useState<Track[] | null>(null)
  const [newPlaylistName, setNewPlaylistName] = useState('')
  /** 「添加到歌单」弹窗中当前选中的已有歌单：单击只选中，双击 / 确认按钮才真正加入 */
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null)
  /** 加入操作在途锁：await 落库期间禁用确认，避免双击 / 连点重复插入 */
  const [addingToPlaylist, setAddingToPlaylist] = useState(false)
  const [logoutConfirm, setLogoutConfirm] = useState(false)

  const currentTrack = state.queue[state.currentIndex]
  const currentMeta = resolveTrackMeta(currentTrack, state.metaOverrides)
  /** 状态栏 / 任务栏显示「歌名 - 歌手」，无歌手时只显示歌名 */
  const statusText = currentTrack
    ? (currentMeta.artist ? `${currentMeta.title} - ${currentMeta.artist}` : currentMeta.title)
    : '喜欢的歌慢慢听，喜欢的事慢慢做'

  const applyTheme = (theme: 'light' | 'dark' | 'system') => {
    const actual = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme
    document.documentElement.setAttribute('data-theme', actual)
    document.documentElement.style.colorScheme = actual
  }

  // 主题设置或系统明暗变化时自动应用（hydrate 恢复设置后也会触发）
  useEffect(() => {
    applyTheme(state.settings.theme)
  }, [state.settings.theme, systemDark])

  // 同步原生窗口标题：任务栏 / 系统状态栏显示当前曲目
  useEffect(() => {
    window.electronAPI.setWindowTitle(statusText)
  }, [statusText])

  // 全局快捷键：主进程触发后在这里控制播放器，托盘 / 后台也生效
  useEffect(() => windowApi.onHotkeyAction((action) => {
    const store = useAppStore.getState()
    if (action === 'playPause') togglePlay()
    else if (action === 'next') store.next()
    else if (action === 'prev') store.prev()
    else if (action === 'volumeUp') store.setVolume(Math.min(1, store.volume + 0.05))
    else if (action === 'volumeDown') store.setVolume(Math.max(0, store.volume - 0.05))
  }), [togglePlay])

  // 初始化：恢复状态 + 从主进程读取 / 监听系统主题
  useEffect(() => {
    void state.hydrate().then(async () => {
      // 启动行为：恢复上次打开的歌单（只恢复视图与选中项，不恢复播放位置）
      if (useAppStore.getState().settings.startupRestorePlaylist === false) return
      const cfg = await window.electronAPI
        .storeGet<{ lastPlaylistId?: string }>('uiConfig').catch(() => null)
      if (cfg?.lastPlaylistId) useAppStore.getState().setActiveView('library')
    })

    const api = window.electronAPI
    if (typeof api.isSystemDark === 'function' && typeof api.onSystemThemeChange === 'function') {
      void api.isSystemDark()
        .then(setSystemDark)
        .catch(() => setSystemDark(window.matchMedia('(prefers-color-scheme: dark)').matches))
      const offTheme = api.onSystemThemeChange(setSystemDark)
      return () => offTheme()
    }
    // 旧 preload 尚未加载新接口时兜底，避免整个初始化 effect 抛错
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const fallback = () => setSystemDark(mq.matches)
    fallback()
    mq.addEventListener('change', fallback)
    return () => mq.removeEventListener('change', fallback)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 每首曲目（含合集每个分 P）真正开始播放就写一条流水。
  // 旧逻辑靠 5 秒轮询 + 进度 >80%，短歌、自动切歌、duration 取不到时都会漏记。
  const lastRecordedRef = useRef<{ trackId: string; at: number } | null>(null)
  const currentTrackId = state.queue[state.currentIndex]?.id
  const isPlaying = state.isPlaying
  useEffect(() => {
    const store = useAppStore.getState()
    const track = store.queue[store.currentIndex]
    if (!track || !store.isPlaying) return
    const last = lastRecordedRef.current
    // 同一首 60 秒内不重复记：单曲循环 / 暂停恢复都算一次
    if (last?.trackId === track.id && Date.now() - last.at < 60000) return
    const record: PlayRecord = {
      id: uid(),
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      cover: track.cover,
      playedAt: Date.now(),
      duration: store.duration || track.duration || 0,
      page: track.page,
    }
    lastRecordedRef.current = { trackId: track.id, at: record.playedAt }
    store.addRecord(record)
    window.electronAPI.addPlayRecord(record).catch(() => {})
  }, [currentTrackId, isPlaying])

  /** 替换播放上下文：整个列表替换队列、清空「下一首播放」插队，从 index 开始 */
  const playTracks = (tracks: Track[], index: number) => {
    if (!tracks.length) return
    state.replaceContext(tracks, index)
    setShowLyrics(false)
  }

  /** 追加到当前队列末尾（不打断当前播放，不改变上下文来源） */
  const addToQueue = (track: Track) => {
    state.appendToContext([track])
    state.showToast(`已加入播放列表：${track.title}`, 'success')
  }

  /** 添加到歌单：打开应用内歌单选择弹窗（支持单曲与批量，弹窗内可直接新建歌单） */
  const addToPlaylist = (track: Track) => {
    addTracksToPlaylist([track])
  }

  /** 关闭弹窗时一并清空选择态，避免下次打开残留选中项导致误加 */
  const closeAddModal = () => {
    setAddTrackTarget(null)
    setSelectedPlaylistId(null)
  }

  /** 批量添加到歌单：需求5——只接收合集展开后的单P / 单曲 */
  const addTracksToPlaylist = (tracks: Track[]) => {
    if (!tracks.length) return
    setNewPlaylistName('')
    setSelectedPlaylistId(null)
    setAddTrackTarget(tracks)
  }

  /**
   * 确认把目标曲目（单曲或批量）加入指定歌单。
   * 修复点：① 按 cid 去重而非 id（搜索结果 id=bvid:0 会漏判重复）；
   * ② 等待落库结果再提示成功 / 关弹窗 / 触发匹配，失败时保留弹窗让用户重试；
   * ③ 在途加锁，避免双击与确认按钮连点造成重复插入。
   */
  const doAddToPlaylist = async (playlistId: string) => {
    if (addingToPlaylist) return
    const targets = addTrackTarget
    if (!targets?.length) return
    const store = useAppStore.getState()
    const playlist = store.playlists.find((p) => p.id === playlistId)
    if (!playlist) return
    // 目标歌单已有 cid + 本批已选 cid 双重去重，保留首次出现顺序
    const exist = new Set(playlist.tracks.map(cidOfTrack).filter(Boolean))
    const seen = new Set<number>()
    const candidates = targets.filter((t) => {
      const cid = cidOfTrack(t)
      if (!cid || exist.has(cid) || seen.has(cid)) return false
      seen.add(cid)
      return true
    })
    if (!candidates.length) {
      store.showToast('这些歌曲都已在歌单中', 'info')
      closeAddModal()
      return
    }
    // 新歌插到歌单最前面；歌单最多 999 首，超出的尾部曲目不再保留
    const MAX_PLAYLIST_TRACKS = 999
    const adding = candidates.slice(0, MAX_PLAYLIST_TRACKS)
    const overflow = candidates.length - adding.length
    setAddingToPlaylist(true)
    try {
      const ok = await store.setPlaylists(
        store.playlists.map((p) =>
          p.id === playlistId
            ? { ...p, tracks: [...adding, ...p.tracks].slice(0, MAX_PLAYLIST_TRACKS), updatedAt: Date.now() }
            : p,
        ),
      )
      // setPlaylists 失败时已回滚并提示，这里保留弹窗让用户重试，不再误报成功
      if (!ok) return
      store.showToast(
        `已加入「${playlist.name}」${adding.length} 首（已置顶）${overflow ? `，超出 999 首上限的 ${overflow} 首未加入` : ''}`,
        'success',
      )
      closeAddModal()
      // 落库完成后再匹配：确保 autoMatch 写 match_* / song_cache 时 music 行已就绪
      await store.autoMatchTracks(adding)
    } finally {
      setAddingToPlaylist(false)
    }
  }

  /** 在「添加到歌单」弹窗内直接新建歌单，并把当前选中的曲目放进去 */
  const createPlaylistAndAdd = async () => {
    if (addingToPlaylist) return
    const name = newPlaylistName.trim()
    if (!name) {
      state.showToast('请输入歌单名称', 'error')
      return
    }
    const seen = new Set<number>()
    const tracks = (addTrackTarget ?? []).filter((t) => {
      const cid = cidOfTrack(t)
      if (!cid || seen.has(cid)) return false
      seen.add(cid)
      return true
    })
    const now = Date.now()
    const playlist: Playlist = {
      id: uid(), name, tracks,
      createdAt: now, updatedAt: now, source: 'local', type: 'my',
    }
    const store = useAppStore.getState()
    setAddingToPlaylist(true)
    try {
      const ok = await store.setPlaylists([...store.playlists, playlist])
      if (!ok) return
      setNewPlaylistName('')
      closeAddModal()
      store.showToast(
        tracks.length ? `已创建「${name}」并加入 ${tracks.length} 首` : `歌单「${name}」已创建`,
        'success',
      )
      if (tracks.length) await store.autoMatchTracks(tracks)
    } finally {
      setAddingToPlaylist(false)
    }
  }

  const handleLogout = async () => {
    await biliApi.logout()
    state.setUser(null)
    state.showToast('已退出登录', 'success')
    setLogoutConfirm(false)
  }

  const renderContent = () => {
    const view = state.activeView
    if (view === 'search') {
      return <SearchView onPlayTracks={playTracks} onAddToPlaylist={addToPlaylist} onAddToQueue={addToQueue} />
    }
    if (view === 'library') {
      return <LibraryView onPlayTracks={playTracks} onAddToPlaylist={addToPlaylist} onAddTracksToPlaylist={addTracksToPlaylist} onAddToQueue={addToQueue} syncSource={null} />
    }
    if (BILI_VIEWS.includes(view)) {
      return <LibraryView onPlayTracks={playTracks} onAddToPlaylist={addToPlaylist} onAddTracksToPlaylist={addTracksToPlaylist} onAddToQueue={addToQueue} syncSource={view} />
    }
    if (view === 'profile') {
      return <ProfileView onPlayTracks={playTracks} onAddToPlaylist={addToPlaylist} onAddToQueue={addToQueue} />
    }
    if (view === 'settings') {
      return <SettingsView onLogout={() => setLogoutConfirm(true)} />
    }
    return <SearchView onPlayTracks={playTracks} onAddToPlaylist={addToPlaylist} onAddToQueue={addToQueue} />
  }

  const toastIcon = () => {
    if (state.toast?.type === 'success') return <CheckCircle2 size={16} />
    if (state.toast?.type === 'error') return <AlertCircle size={16} />
    return <Info size={16} />
  }

  return (
    <div className={`app ${showLyrics ? 'lyrics-full' : ''}`}>
      {/* 自定义标题栏 / 状态栏：显示当前「歌名 - 歌手」 */}
      <div className="titlebar">
        <span className="titlebar-text" title={statusText} style={{ fontSize: 11 }}>{statusText}</span>
        <div className="win-actions">
          <button onClick={() => window.electronAPI.minimize()} title="最小化"><Minus size={14} /></button>
          <button onClick={() => window.electronAPI.maximize()} title="最大化"><Square size={12} /></button>
          <button className="close" onClick={() => window.electronAPI.close()} title="关闭"><X size={15} /></button>
        </div>
      </div>

      <Sidebar
          onLogin={() => setShowLogin(true)}
          onLogout={() => setLogoutConfirm(true)}
      />

      <div className="main">
        <div className="content">
          {/* 底层视图保留挂载（仅隐藏），退出歌词页后回到进入前的确切位置，
              例如收藏/订阅合集里某个具体合集的详情 */}
          <div className="view-underlay" style={showLyrics ? { display: 'none' } : undefined}>
            {renderContent()}
          </div>
          {showLyrics && (
            <LyricsView
              onClose={() => setShowLyrics(false)}
              onManualSearch={() => setShowLyricsSearch(true)}
              onEditMeta={() => setShowTrackMeta(true)}
              seek={seek}
            />
          )}
        </div>
        <Player
          onTogglePlaylist={() => setShowQueue(!showQueue)}
          onShowLyrics={() => {
            if (useAppStore.getState().settings.showLyrics === false) {
              useAppStore.getState().showToast('歌词显示已关闭，可在设置中开启', 'info')
              return
            }
            setShowLyrics(!showLyrics)
          }}
          seek={seek}
          onTogglePlay={togglePlay}
        />
      </div>

      {showLogin && <LoginModal onClose={() => setShowLogin(false)} />}
      {showQueue && <QueueDrawer onClose={() => setShowQueue(false)} />}
      {showLyricsSearch && <LyricsSearchModal onClose={() => setShowLyricsSearch(false)} />}
      {showTrackMeta && <TrackMetaModal onClose={() => setShowTrackMeta(false)} />}

      {/* 添加歌曲到歌单 */}
      {addTrackTarget && (
        <div className="modal-overlay" onClick={() => closeAddModal()}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 400 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <h2 style={{ fontSize: 18 }}>添加到歌单</h2>
              <button className="btn ghost small" onClick={() => closeAddModal()}><X size={16} /></button>
            </div>
            <p className="desc">
              {addTrackTarget.length === 1
                ? addTrackTarget[0].title
                : `共 ${addTrackTarget.length} 首（合集中的每一P按单曲加入）`}
            </p>
            {state.playlists.length > 0 ? (
              <>
                <p className="desc" style={{ marginBottom: 6 }}>单击选中，双击歌单或点下方确认才会加入。</p>
                <div style={{ maxHeight: 240, overflowY: 'auto' }}>
                  {state.playlists.map((p) => (
                    <button
                      key={p.id}
                      className={`nav-item ${selectedPlaylistId === p.id ? 'active' : ''}`}
                      style={{ width: '100%', textAlign: 'left', padding: '10px 12px' }}
                      title="单击选中，双击添加到该歌单"
                      onClick={() => setSelectedPlaylistId(p.id)}
                      onDoubleClick={() => { if (!addingToPlaylist) void doAddToPlaylist(p.id) }}
                    >
                      <Music2Icon />
                      <span style={{ flex: 1 }}>{p.name}</span>
                      <span className="badge">{p.tracks.length}</span>
                    </button>
                  ))}
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
                  <button
                    className="btn primary small"
                    disabled={!selectedPlaylistId || addingToPlaylist}
                    onClick={() => { if (selectedPlaylistId) void doAddToPlaylist(selectedPlaylistId) }}
                  >
                    确认添加到「{state.playlists.find((p) => p.id === selectedPlaylistId)?.name ?? ''}」
                  </button>
                </div>
              </>
            ) : (
              <p className="desc">还没有歌单，在下面新建一个吧。</p>
            )}
            <div style={{ borderTop: '1px solid var(--border)', marginTop: 10, paddingTop: 12 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="input"
                  value={newPlaylistName}
                  onChange={(e) => setNewPlaylistName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') createPlaylistAndAdd() }}
                  placeholder="新建歌单名称"
                />
                <button className="btn primary small" disabled={addingToPlaylist} onClick={() => void createPlaylistAndAdd()}>
                  <Plus size={14} /> 新建并添加
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 退出登录确认 */}
      {logoutConfirm && (
        <ConfirmDialog
          title="退出登录"
          message="确定要退出 B 站登录吗？退出后无法访问收藏夹等需要登录的内容。"
          confirmText="退出"
          danger
          onConfirm={handleLogout}
          onCancel={() => setLogoutConfirm(false)}
        />
      )}

      {state.toast && (
        <div className={`toast ${state.toast.type}`}>
          {toastIcon()} <span style={{ marginLeft: 8 }}>{state.toast.message}</span>
        </div>
      )}
    </div>
  )
}

/** 自绘音符图标（lucide 无合适图标时的本地替代） */
function Music2Icon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 18V5l12-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="16" r="3" />
    </svg>
  )
}
