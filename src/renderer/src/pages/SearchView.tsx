/**
 * @file SearchView.tsx
 * @description 发现音乐页面：B 站关键词 / BV 号 / 链接搜索、热搜与输入联想、结果分页及分 P 展开，并把结果交给曲目列表组件展示。
 * @dependencies react, lucide-react, ../../../bridge/ipcClient（biliApi / toFriendlyError）, ../store（useAppStore）, ../utils（toTrack）, ../components/TrackCollectionList, ../../../bridge/types（SearchVideo / Track）
 * @usedBy App.tsx（导航「发现音乐」及默认页）
 * @note 输入 BV 号 / b23.tv 短链时走 resolveLink + videoDetails 直接展示单条结果，而非搜索列表；联想请求有 300ms 防抖。
 */
import { useEffect, useRef, useState } from 'react'
import { Search, Flame, Music2 } from 'lucide-react'
import { biliApi, toFriendlyError } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import { toTrack } from '../utils'
import { TrackCollectionList } from '../components/TrackCollectionList'
import type { SearchVideo, Track } from '../../../bridge/types'

interface SearchViewProps {
  onPlayTracks: (tracks: Track[], index: number) => void
  onAddToPlaylist: (track: Track) => void
  onAddToQueue: (track: Track) => void
}

export function SearchView({ onPlayTracks, onAddToPlaylist, onAddToQueue }: SearchViewProps) {
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<SearchVideo[]>([])
  const [hotSearches, setHotSearches] = useState<any[]>([])
  const [suggestions, setSuggestions] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [page, setPage] = useState(1)
  const [searched, setSearched] = useState(false)
  const { showToast } = useAppStore()
  const suggestTimer = useRef<number>()

  useEffect(() => {
    biliApi.hotSearches()
      .then(setHotSearches)
      .catch(() => {})
  }, [])

  const doSearch = async (term: string, p = 1) => {
    if (!term.trim()) return
    setLoading(true)
    setSearched(true)
    setSuggestions([])
    try {
      const resolved = await biliApi.resolveLink(term.trim())
      if (resolved && p === 1) {
        const details = await biliApi.videoDetails(resolved)
        const pages = await biliApi.pageList(resolved).catch(() => [])
        setResults([{
          bvid: resolved,
          title: details.title,
          author: details.owner?.name ?? '',
          mid: details.owner?.mid ?? 0,
          pic: details.pic,
          duration: `${Math.floor(details.duration / 60)}:${String(details.duration % 60).padStart(2, '0')}`,
          play: details.stat?.view ?? 0,
        }])
        showToast(`已识别视频，共 ${pages.length || 1} 个分P，点击可展开`, 'success')
      } else {
        const res = await biliApi.search(term.trim(), p)
        setResults(res.result)
      }
      setPage(p)
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setLoading(false)
    }
  }

  const handleInput = (value: string) => {
    setKeyword(value)
    window.clearTimeout(suggestTimer.current)
    if (value.trim()) {
      suggestTimer.current = window.setTimeout(() => {
        biliApi.suggestions(value).then(setSuggestions).catch(() => {})
      }, 300)
    } else {
      setSuggestions([])
    }
  }

  return (
    <div className="page">
      <div className="page-fixed">
        <div className="page-header">
          <div>
            <h1 className="page-title">发现音乐</h1>
            <p className="page-subtitle">搜索 B 站视频、BV 号或粘贴链接，开始收听</p>
          </div>
          <div className="search-box" style={{ position: 'relative' }}>
            <Search size={17} />
            <input
              value={keyword}
              onChange={(e) => handleInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && doSearch(keyword)}
              placeholder="搜索歌曲、BV 号或 b23.tv 链接"
            />
            {suggestions.length > 0 && (
              <div style={{
                position: 'absolute', top: 46, left: 0, right: 0,
                background: 'var(--bg-panel)', border: '1px solid var(--border)',
                borderRadius: 10, padding: 6, zIndex: 50,
                boxShadow: '0 12px 40px rgba(0,0,0,0.4)',
              }}>
                {suggestions.slice(0, 8).map((s, i) => (
                  <button key={i} className="nav-item" style={{ padding: '8px 10px' }}
                    onClick={() => { setKeyword(s.value ?? s.keyword); void doSearch(s.value ?? s.keyword) }}>
                    <Search size={13} /> {s.value ?? s.keyword}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="page-scroll">
        {!searched ? (
          <div>
            <h2 style={{ fontSize: 16, marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Flame size={18} color="var(--accent)" /> 热门搜索
            </h2>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              {hotSearches.length ? hotSearches.map((item, i) => (
                <button key={i} className="btn ghost" onClick={() => { setKeyword(item.keyword); void doSearch(item.keyword) }}>
                  <span style={{ color: i < 3 ? 'var(--accent)' : 'var(--text-muted)' }}>{i + 1}</span>
                  {item.keyword}
                </button>
              )) : (
                <div className="empty-state" style={{ padding: 40 }}>热搜加载中…</div>
              )}
            </div>
            <div style={{ marginTop: 40, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
              <Music2 size={36} style={{ opacity: 0.3, marginBottom: 12 }} />
              <p>输入关键词、BV 号或 B 站链接开始搜索</p>
              <p style={{ fontSize: 12, marginTop: 6 }}>支持 av 号、BV 号、b23.tv 短链及完整视频链接</p>
            </div>
          </div>
        ) : loading ? (
          <div className="spinner" />
        ) : results.length ? (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <p style={{ color: 'var(--text-muted)', fontSize: 13 }}>“{keyword}” 的搜索结果 · 点击可展开分P合集</p>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn ghost small" disabled={page <= 1} onClick={() => doSearch(keyword, page - 1)}>上一页</button>
                <span style={{ padding: '6px 10px', color: 'var(--text-muted)', fontSize: 13 }}>第 {page} 页</span>
                <button className="btn ghost small" onClick={() => doSearch(keyword, page + 1)}>下一页</button>
              </div>
            </div>
            <TrackCollectionList
              tracks={results.map((item) => toTrack(item))}
              onPlayTracks={onPlayTracks}
              onAddToPlaylist={onAddToPlaylist}
              onAddToQueue={onAddToQueue}
            />
          </div>
        ) : (
          <div className="empty-state"><Search size={40} /><p>没有找到相关结果</p></div>
        )}
      </div>
    </div>
  )
}
