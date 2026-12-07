/**
 * @file Player.tsx
 * @description 底部播放器控制条：曲目信息与封面、播放 / 暂停、上下曲、播放模式、进度条、音量 / 静音、收藏及歌词 / 队列入口。
 * @dependencies react, lucide-react, ../store（useAppStore）, ../utils（formatTime / resolveTrackMeta）, ./CoverImage, ../../../bridge/types（PlayMode）
 * @usedBy App.tsx（常驻底部渲染，并通过 props 注入 useAudio 的 seek / togglePlay）
 * @note 播放 / 暂停走受控入口 onTogglePlay；取消静音恢复静音前音量；封面点击进歌词页。
 */
import { useRef } from 'react'
import {
  SkipBack, SkipForward, Play, Pause, Shuffle, Repeat, Repeat1,
  Volume2, VolumeX, ListMusic, Heart,
} from 'lucide-react'
import { useAppStore } from '../store'
import { formatTime, resolveTrackMeta } from '../utils'
import { CoverImage } from './CoverImage'
import type { PlayMode } from '../../../bridge/types'

interface PlayerProps {
  onTogglePlaylist: () => void
  onShowLyrics: () => void
  seek: (time: number) => void
  /** 受控播放/暂停入口，由 useAudio 提供，避免在事件回调里互相触发 */
  onTogglePlay: () => void
}

export function Player({ onTogglePlaylist, onShowLyrics, seek, onTogglePlay }: PlayerProps) {
  const state = useAppStore()
  const track = state.queue[state.currentIndex]
  const meta = resolveTrackMeta(track, state.metaOverrides)
  const liked = track ? state.isFavorite(track.id) : false
  /** 取消静音时恢复到静音前的音量；没有记录则用设置里的默认音量 */
  const lastVolumeRef = useRef(state.volume)

  const toggleMute = () => {
    if (state.volume > 0) {
      lastVolumeRef.current = state.volume
      state.setVolume(0)
    } else {
      state.setVolume(lastVolumeRef.current || (state.settings.defaultVolume ?? 0.5))
    }
  }

  const toggleFavorite = () => {
    if (!track) return
    const added = state.toggleFavorite(track)
    state.showToast(added ? '已加入红心' : '已取消红心', 'success')
  }

  const modeLabel: Record<PlayMode, string> = {
    sequence: '顺序播放', loop: '列表循环', single: '单曲循环', shuffle: '随机播放',
  }
  const modeIcon = () => {
    if (state.playMode === 'shuffle') return <Shuffle size={17} />
    if (state.playMode === 'single') return <Repeat1 size={17} />
    if (state.playMode === 'loop') return <Repeat size={17} />
    return <ListMusic size={17} />
  }
  const cycleMode = () => {
    const modes: PlayMode[] = ['sequence', 'loop', 'single', 'shuffle']
    const next = modes[(modes.indexOf(state.playMode) + 1) % modes.length]
    state.setPlayMode(next)
  }

  const handleProgressClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const ratio = (e.clientX - rect.left) / rect.width
    seek(ratio * state.duration)
  }
  const handleVolumeClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const ratio = (e.clientX - rect.left) / rect.width
    state.setVolume(Math.max(0, Math.min(1, ratio)))
  }

  return (
    <div className="player">
      {/* 左侧：曲目信息，封面可点击进入歌词页 */}
      <div className="player-track">
        {track ? (
          <>
            <button className="player-cover-btn" onClick={onShowLyrics} title="打开歌词页">
              <CoverImage src={meta.cover} fallbackSrc={track.cover} cachePriority alt="" />
            </button>
            <div className="meta">
              <div className="title">{meta.title}</div>
              <div className="artist">{meta.artist}{track.page > 1 ? `${meta.artist ? ' · ' : ''}P${track.page}` : ''}</div>
            </div>
            <button
              className={`fav-btn ${liked ? 'liked' : ''}`}
              onClick={toggleFavorite}
              title={liked ? '取消红心' : '红心'}
            >
              <Heart size={17} fill={liked ? 'currentColor' : 'none'} />
            </button>
          </>
        ) : (
          <>
            <button className="player-cover-btn" onClick={onShowLyrics} title="打开歌词页">
              <div className="player-cover-placeholder" />
            </button>
            <div className="meta">
              <div className="artist">暂无播放</div>
              <div className="artist">从 B 站搜索或打开歌单开始</div>
            </div>
          </>
        )}
      </div>

      {/* 中间：控制与进度 */}
      <div className="player-center">
        <div className="player-controls">
          <button className={state.playMode !== 'sequence' ? 'active' : ''} onClick={cycleMode} title={`播放模式：${modeLabel[state.playMode]}（点击切换）`}>
            {modeIcon()}
          </button>
          <button onClick={state.prev} title="上一首"><SkipBack size={20} fill="currentColor" /></button>
          <button className="play-btn" onClick={onTogglePlay} title={state.isPlaying ? '暂停' : '播放'}>
            {state.isPlaying ? <Pause size={19} fill="currentColor" /> : <Play size={19} fill="currentColor" style={{ marginLeft: 2 }} />}
          </button>
          <button onClick={state.next} title="下一首"><SkipForward size={20} fill="currentColor" /></button>
        </div>
        <div className="progress-wrap">
          <span className="time">{formatTime(state.currentTime)}</span>
          <div className="progress-bar" onClick={handleProgressClick}>
            <div className="fill" style={{ width: `${state.duration ? (state.currentTime / state.duration) * 100 : 0}%` }} />
          </div>
          <span className="time">{formatTime(state.duration)}</span>
        </div>
      </div>

      {/* 右侧：音量与工具（歌词按钮为文字「词」） */}
      <div className="player-extra">
        <button
          className={`lyric-btn ${state.lyrics ? 'active' : ''}`}
          onClick={onShowLyrics}
          title="歌词"
        >
          词
        </button>
        <button onClick={onTogglePlaylist} title="播放队列"><ListMusic size={18} /></button>
        <div className="volume-wrap">
          <button onClick={toggleMute} title="静音">
            {state.volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}
          </button>
          <div className="volume-slider" onClick={handleVolumeClick}>
            <div className="fill" style={{ width: `${state.volume * 100}%` }} />
          </div>
        </div>
      </div>
    </div>
  )
}
