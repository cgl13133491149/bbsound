/**
 * @file LyricsSearchModal.tsx
 * @description 手动搜索歌词弹窗：按关键词检索曲库并选中结果，立即更新当前播放歌词。
 * @dependencies react, lucide-react, ../../../bridge/ipcClient（lyricsApi / toFriendlyError）, ../store（useAppStore）
 * @usedBy App.tsx（歌词页「搜索歌词」按钮触发渲染）
 * @note 选中后直接 setLyrics 并关闭弹窗；仅更新当前播放状态，写库由 TrackMetaModal 负责。
 */
import { useState } from 'react'
import { X, Search, Loader2 } from 'lucide-react'
import { lyricsApi, toFriendlyError } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'

interface Props {
  onClose: () => void
}

export function LyricsSearchModal({ onClose }: Props) {
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<{ id: number; title: string; artist: string }[]>([])
  const [loading, setLoading] = useState(false)
  const { setLyrics, showToast } = useAppStore()

  const search = async () => {
    if (!keyword.trim()) return
    setLoading(true)
    try {
      setResults(await lyricsApi.search(keyword.trim()))
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setLoading(false)
    }
  }

  const selectLyric = async (id: number) => {
    try {
      const lyrics = await lyricsApi.byId(id)
      setLyrics(lyrics)
      showToast('歌词已更新', 'success')
      onClose()
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 520 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <h2>手动搜索歌词</h2>
          <button className="btn ghost small" onClick={onClose}><X size={16} /></button>
        </div>
        <p className="desc">搜索并手动选择匹配的歌词</p>
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <input
            type="text"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()}
            placeholder="输入歌曲名或歌手"
            style={{ flex: 1 }}
          />
          <button className="btn primary" onClick={search} disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <Search size={15} />} 搜索
          </button>
        </div>
        <div style={{ maxHeight: 360, overflowY: 'auto' }}>
          {results.map((item) => (
            <button
              key={item.id}
              className="nav-item"
              style={{ width: '100%', textAlign: 'left', padding: '12px' }}
              onClick={() => selectLyric(item.id)}
            >
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 14 }}>{item.title}</div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>{item.artist}</div>
              </div>
            </button>
          ))}
          {!loading && results.length === 0 && keyword && (
            <div className="empty-state" style={{ padding: 30 }}><p>没有找到匹配的歌词</p></div>
          )}
        </div>
      </div>
    </div>
  )
}
