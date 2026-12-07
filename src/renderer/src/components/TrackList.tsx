/**
 * @file TrackList.tsx
 * @description 简单曲目列表：展示序号 / 封面 / 歌名 / 歌手 / 时长，支持双击播放及加入队列、加入歌单操作。
 * @dependencies react, lucide-react, ../../../bridge/types（Track）, ../store（useAppStore）, ../utils（formatTime）, ./CoverImage
 * @usedBy 当前项目中未发现调用方（全项目 Grep 仅见自身定义，疑为遗留 / 备用组件）
 * @note 当前行由 store.queue[currentIndex] 判定；功能与 TrackCollectionList 部分重叠。
 */
import { Play, Plus, MoreHorizontal } from 'lucide-react'
import type { Track } from '../../../bridge/types'
import { useAppStore } from '../store'
import { formatTime } from '../utils'
import { CoverImage } from './CoverImage'

interface TrackListProps {
  tracks: Track[]
  onPlay: (index: number) => void
  onAddToQueue?: (track: Track) => void
  onAddToPlaylist?: (track: Track) => void
}

export function TrackList({ tracks, onPlay, onAddToQueue, onAddToPlaylist }: TrackListProps) {
  const { queue, currentIndex, isPlaying } = useAppStore()

  if (!tracks.length) {
    return <div className="empty-state">这里还没有歌曲</div>
  }

  return (
    <div className="track-list">
      {tracks.map((track, index) => {
        const isCurrent =
          queue[currentIndex]?.id === track.id
        return (
          <div
            key={`${track.id}-${index}`}
            className={`track-row ${isCurrent ? 'playing' : ''}`}
            onDoubleClick={() => onPlay(index)}
          >
            <div className="index" onClick={() => onPlay(index)}>
              {isCurrent && isPlaying ? '♪' : index + 1}
            </div>
            <CoverImage src={track.cover} alt="" onClick={() => onPlay(index)} />
            <div className="meta" onClick={() => onPlay(index)}>
              <div className="title">{track.title}</div>
              <div className="artist">{track.artist}</div>
            </div>
            <div className="duration">{track.duration ? formatTime(track.duration) : '--:--'}</div>
            <div className="actions">
              {onAddToQueue && (
                <button title="添加到队列" onClick={() => onAddToQueue(track)}><Plus size={16} /></button>
              )}
              {onAddToPlaylist && (
                <button title="加入歌单" onClick={() => onAddToPlaylist(track)}><MoreHorizontal size={16} /></button>
              )}
              <button title="立即播放" onClick={() => onPlay(index)}><Play size={15} /></button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
