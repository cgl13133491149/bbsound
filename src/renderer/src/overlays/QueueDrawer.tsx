/**
 * @file QueueDrawer.tsx
 * @description 播放队列抽屉：展示主队列与「下一首播放」插队队列，支持点击播放、移除、拖拽排序与清空。
 * @dependencies react, lucide-react, ../store（useAppStore）, ../utils（formatTime / resolveTrackMeta）, ../components/CoverImage
 * @usedBy App.tsx（播放器「播放队列」按钮触发渲染）
 * @note 拖拽排序调用 store.reorderQueue；插队队列优先消费，播完回到主上下文。
 */
import { useState } from 'react'
import { X, Trash2, Music2, SkipForward } from 'lucide-react'
import { useAppStore } from '../store'
import { formatTime, resolveTrackMeta } from '../utils'
import { CoverImage } from '../components/CoverImage'

export function QueueDrawer({ onClose }: { onClose: () => void }) {
  const {
    queue, nextUp, currentIndex, playAt, clearQueue,
    removeFromQueue, removeFromNextUp, reorderQueue, showToast, metaOverrides,
  } = useAppStore()
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)

  const drop = (to: number) => {
    if (dragIndex !== null && dragIndex !== to) reorderQueue(dragIndex, to)
    setDragIndex(null)
    setDragOverIndex(null)
  }

  return (
    <div className="modal-overlay" onClick={onClose} style={{ justifyContent: 'flex-end', alignItems: 'stretch' }}>
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 420, maxWidth: '90vw', height: '100%',
          background: 'var(--bg-panel)', borderLeft: '1px solid var(--border)',
          padding: '24px 20px', overflowY: 'auto',
          boxShadow: '-12px 0 40px rgba(0,0,0,0.4)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
          <h2 style={{ fontSize: 18 }}>
            播放队列 <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>({queue.length})</span>
          </h2>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              className="btn ghost small" title="清空队列和上下文并停止播放"
              disabled={!queue.length && !nextUp.length}
              onClick={() => { clearQueue(); showToast('已清空播放队列', 'info') }}
            >
              <Trash2 size={14} /> 清空列表
            </button>
            <button className="btn ghost small" onClick={onClose}><X size={16} /></button>
          </div>
        </div>

        {nextUp.length > 0 && (
          <div className="queue-nextup" style={{ marginBottom: 18 }}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 6, fontSize: 12,
              color: 'var(--accent)', marginBottom: 8, fontWeight: 600,
            }}>
              <SkipForward size={13} /> 下一首播放（{nextUp.length}）· 播完后回到原队列
            </div>
            {nextUp.map((track, i) => (
              <div
                key={`${track.id}-${i}`}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10,
                  padding: '6px 8px', borderRadius: 8, background: 'var(--bg-elevated)', marginBottom: 4,
                }}
              >
                <CoverImage src={track.cover} alt="" style={{ width: 34, height: 26 }} />
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13 }}>
                  {resolveTrackMeta(track, metaOverrides).title}
                </span>
                <button
                  title="取消插队"
                  style={{ color: 'var(--text-muted)', padding: 4 }}
                  onClick={() => removeFromNextUp(i)}
                ><X size={13} /></button>
              </div>
            ))}
          </div>
        )}

        {queue.length ? (
          <div className="track-list">
            {queue.map((track, i) => (
              <div
                key={`${track.id}-${i}`}
                className={`track-row queue-row ${i === currentIndex ? 'playing' : ''} ${dragOverIndex === i ? 'drag-over' : ''}`}
                style={{ gridTemplateColumns: '20px 40px 1fr auto auto' }}
                draggable
                onDragStart={() => setDragIndex(i)}
                onDragOver={(e) => { e.preventDefault(); setDragOverIndex(i) }}
                onDragEnd={() => { setDragIndex(null); setDragOverIndex(null) }}
                onDrop={() => drop(i)}
                onClick={() => playAt(i)}
                title="拖动可调整顺序，点击可播放"
              >
                <div className="index">{i === currentIndex ? '♪' : i + 1}</div>
                <CoverImage src={track.cover} alt="" style={{ width: 40, height: 30 }} />
                <div className="meta">
                  <div className="title">{resolveTrackMeta(track, metaOverrides).title}</div>
                  <div className="artist">{resolveTrackMeta(track, metaOverrides).artist}</div>
                </div>
                <div className="duration">{track.duration ? formatTime(track.duration) : '--:--'}</div>
                <button
                  title="从队列中移除"
                  style={{ color: 'var(--text-muted)', padding: 4 }}
                  onClick={(e) => { e.stopPropagation(); removeFromQueue(i) }}
                ><X size={14} /></button>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty-state"><Music2 size={40} /><p>队列为空</p></div>
        )}
      </div>
    </div>
  )
}
