/**
 * @file ProfileView.tsx
 * @description 听歌记录页面：按分 P 维度统计播放次数 / 累计时长 / 不同曲目数，展示播放排行并支持清空记录。
 * @dependencies react, lucide-react, ../store（useAppStore）, ../utils（stripHtml）, ../components/Dialog（ConfirmDialog）, ../components/TrackCollectionList, ../../../bridge/types（Track）
 * @usedBy App.tsx（导航「听歌记录」页）
 * @note 每个分 P 以 trackId（bvid:cid）单独统计，不按 bvid 合并；清空记录统一走 store.clearRecords（Main 端 PlayHistoryService），不可恢复。
 */
import { useState } from 'react'
import { BarChart3, PlayCircle, Clock3, Trash2 } from 'lucide-react'
import { useAppStore } from '../store'
import { stripHtml } from '../utils'
import { ConfirmDialog } from '../components/Dialog'
import { TrackCollectionList } from '../components/TrackCollectionList'
import type { Track } from '../../../bridge/types'

interface ProfileViewProps {
  onPlayTracks: (tracks: Track[], index: number) => void
  onAddToPlaylist: (track: Track) => void
  onAddToQueue: (track: Track) => void
}

interface RecordGroup {
  bvid: string
  title: string
  artist: string
  cover: string
  duration: number
  trackId: string
  page?: number
  count: number
}

export function ProfileView({ onPlayTracks, onAddToPlaylist, onAddToQueue }: ProfileViewProps) {
  const { records, showToast, clearRecords } = useAppStore()
  const [clearConfirm, setClearConfirm] = useState(false)

  const totalPlays = records.length
  const totalDuration = records.reduce((sum, r) => sum + (r.duration || 0), 0)
  const totalHours = (totalDuration / 3600).toFixed(1)

  // 每个分 P 单独一行：trackId 形如 bvid:cid，不再按 bvid 合并
  const groups = new Map<string, RecordGroup>()
  for (const r of records) {
    const trackId = r.trackId || r.id
    const bvid = trackId.split(':')[0] || trackId
    const existing = groups.get(trackId)
    if (existing) {
      existing.count++
    } else {
      groups.set(trackId, {
        bvid,
        title: r.title,
        artist: r.artist,
        cover: r.cover,
        duration: r.duration,
        trackId,
        page: r.page,
        count: 1,
      })
    }
  }
  const ranked = [...groups.values()].sort((a, b) => b.count - a.count)

  const groupTracks: Track[] = ranked.map((g) => ({
    id: g.trackId,
    bvid: g.bvid,
    cid: Number(g.trackId.split(':')[1] ?? 0),
    title: stripHtml(g.title),
    artist: stripHtml(g.artist),
    cover: g.cover,
    duration: g.duration,
    page: g.page ?? 1,
  }))
  const countMap = new Map(ranked.map((g) => [g.trackId, g.count]))

  const doClearRecords = () => {
    clearRecords()
    setClearConfirm(false)
    showToast('听歌记录已清空', 'success')
  }

  return (
    <div className="page">
      <div className="page-fixed">
        <div className="page-header">
          <div>
            <h1 className="page-title">听歌记录</h1>
            <p className="page-subtitle">合集的每个分P单独统计 · 所有记录仅保存在你的设备上</p>
          </div>
          <button className="btn ghost danger" onClick={() => setClearConfirm(true)}><Trash2 size={15} /> 清空记录</button>
        </div>

        <div className="stat-grid">
          <div className="stat-card">
            <div className="value">{totalPlays}</div>
            <div className="label"><PlayCircle size={13} style={{ verticalAlign: -2 }} /> 播放次数</div>
          </div>
          <div className="stat-card">
            <div className="value">{totalHours}h</div>
            <div className="label"><Clock3 size={13} style={{ verticalAlign: -2 }} /> 累计听歌时长</div>
          </div>
          <div className="stat-card">
            <div className="value">{groups.size}</div>
            <div className="label"><BarChart3 size={13} style={{ verticalAlign: -2 }} /> 不同曲目 / 分P</div>
          </div>
        </div>

        <div className="record-section-title">
          <h2>播放排行</h2>
          <span>每个分P单独一行，右键可加入播放列表</span>
        </div>
      </div>

      <div className="page-scroll">
        {ranked.length ? (
          <TrackCollectionList
            tracks={groupTracks}
            onPlayTracks={onPlayTracks}
            onAddToPlaylist={onAddToPlaylist}
            onAddToQueue={onAddToQueue}
            badge={(t) => `${countMap.get(t.id) ?? 1} 次`}
            singleOnly
          />
        ) : (
          <div className="empty-state"><BarChart3 size={40} /><p>还没有听歌记录，开始播放吧</p></div>
        )}
      </div>

      {clearConfirm && (
        <ConfirmDialog
          title="清空听歌记录"
          message="确定清空所有听歌记录吗？此操作不可恢复。"
          confirmText="清空"
          danger
          onConfirm={doClearRecords}
          onCancel={() => setClearConfirm(false)}
        />
      )}
    </div>
  )
}
