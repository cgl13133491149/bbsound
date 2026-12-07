/**
 * @file MatchDetailModal.tsx
 * @description 匹配信息详情弹窗：展示当前生效的歌名 / 歌手 / 封面 / 歌词来源、匹配结果与 B 站原始信息，并可跳转信息选择或清除匹配。
 * @dependencies react, lucide-react, ../../../bridge/ipcClient（metaApi / toFriendlyError）, ../store（useAppStore）, ../utils（formatTime / stripHtml）, ./TrackMetaModal, ../../../bridge/types（MatchDetail / Track）
 * @usedBy LibraryView.tsx（「我的歌单」右键「匹配信息详情」入口）
 * @note 不展示内部匹配状态列，只显示人类可读来源文案；封面 / 歌词来源文案由主进程按数据库已有字段组装。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { X, Search, Trash2, ChevronDown } from 'lucide-react'
import { metaApi, toFriendlyError } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import { formatTime, stripHtml } from '../utils'
import { TrackMetaModal } from './TrackMetaModal'
import type { MatchDetail, Track } from '../../../bridge/types'

interface Props {
  track: Track
  onClose: () => void
  /** 匹配结果变化后刷新歌单列表 */
  onChanged: () => void
}

/** 次要说明文字样式 */
const muted: CSSProperties = { fontSize: 11, color: 'var(--text-muted)' }
/** 字段值文字样式（允许长文本换行） */
const value: CSSProperties = { fontSize: 13, wordBreak: 'break-all' }

/** 详情分区块：collapsible 时可点击标题展开 / 收起 */
function Block({ title, children, collapsible = false }: {
  title: string; children: ReactNode; collapsible?: boolean
}) {
  const [open, setOpen] = useState(!collapsible)
  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12, marginTop: 12 }}>
      <div
        onClick={() => collapsible && setOpen((v) => !v)}
        style={{
          fontSize: 13, fontWeight: 600, marginBottom: 10,
          display: 'flex', alignItems: 'center', gap: 6,
          cursor: collapsible ? 'pointer' : undefined,
          userSelect: collapsible ? 'none' : undefined,
        }}
      >
        <span>{title}</span>
        {collapsible && (
          <ChevronDown size={14}
            style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />
        )}
      </div>
      {open && children}
    </div>
  )
}

/** 单字段行：左侧标签 + 右侧值 */
function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 10, marginBottom: 6 }}>
      <span style={{ ...muted, width: 92, flexShrink: 0, paddingTop: 2 }}>{label}</span>
      <span style={value}>{children}</span>
    </div>
  )
}

/** 封面缩略图 + 来源说明 */
function Cover({ url, label }: { url: string; label: string }) {
  return (
    <div style={{ flex: 1, minWidth: 0 }}>
      <div style={muted}>{label}</div>
      {url ? (
        <img src={url} alt="" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 6, marginTop: 6 }}
          onError={(e) => { e.currentTarget.style.visibility = 'hidden' }} />
      ) : <div style={{ ...muted, marginTop: 6 }}>无</div>}
    </div>
  )
}

// 封面 / 歌词来源的具体文案由主进程按数据库已有字段组装，弹窗只负责显示。

/**
 * 我的歌单右键「匹配信息详情」独立入口。
 * 按规格不展示内部匹配状态列，只展示人类可读的来源文案。
 */
export function MatchDetailModal({ track, onClose, onChanged }: Props) {
  const { showToast, setTrackMetaOverride } = useAppStore()
  const [detail, setDetail] = useState<MatchDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [showMetaModal, setShowMetaModal] = useState(false)
  // 避免把内联的 onChanged 放进 effect 依赖导致反复请求
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged

  useEffect(() => {
    let alive = true
    setLoading(true)
    metaApi.getDetail(track.id)
      .then((d) => {
        if (!alive) return
        setDetail(d)
        // 主进程可能刚按 cid 把「合集总时长」修正为单P时长，同步刷新列表
        if (d && d.original.duration !== track.duration) onChangedRef.current()
      })
      .catch((e) => { if (alive) showToast(toFriendlyError(e), 'error') })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [track.id, showToast])

  /** 「信息选择」打开信息选择面板，由用户在面板里挑选 / 手动填写 */
  const openMetaConfirm = () => setShowMetaModal(true)

  /** 信息确认保存后同步刷新详情与歌单列表 */
  const onMetaSaved = () => {
    metaApi.getDetail(track.id)
      .then((d) => { if (d) setDetail(d) })
      .catch(() => {})
    onChanged()
  }

  const clear = async () => {
    setBusy(true)
    try {
      await metaApi.clear(track.id)
      setTrackMetaOverride(track.id, null)
      onChanged()
      showToast('已清除搜索匹配的信息，显示回落到 B 站原始数据', 'success')
      onClose()
    } catch (e) { showToast(toFriendlyError(e), 'error') }
    finally { setBusy(false) }
  }

  return (
    <>
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 660, maxHeight: '86vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <h2>匹配信息详情</h2>
          <button className="btn ghost small" onClick={onClose}><X size={16} /></button>
        </div>
        <p className="desc">
          匹配是把 B 站标题清洗后，与 QQ 音乐 / 网易云 / 酷狗等外部音乐平台的搜索结果比对，
          不是与本地数据库比对。
        </p>

        {loading && <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: '16px 0' }}>读取中…</div>}
        {!loading && !detail && (
          <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: '16px 0' }}>
            本地还没有这首曲目的匹配记录，可点「信息选择」手动指定。
          </div>
        )}

        {detail && (
          <>
            <Block title="一、当前生效的显示">
              <Item label="使用的歌曲名">{stripHtml(detail.used?.title || detail.effective.title) || '—'}</Item>
              <Item label="使用的歌手名">{stripHtml(detail.used?.artist || detail.effective.artist) || '—'}</Item>
              <Item label="封面源">{detail.effective.coverSourceLabel}</Item>
              <Item label="歌词源">{detail.effective.lyricsSourceLabel}</Item>
            </Block>

            <Block title="二、匹配详情">
              <Item label="自动匹配结果">
                {detail.matched
                  ? `${stripHtml(detail.matched.title)}${detail.matched.artist ? ` · ${stripHtml(detail.matched.artist)}` : ''}`
                  : '暂无生效的匹配结果'}
              </Item>
              <Item label="匹配来源">{detail.matchSourceLabel}</Item>
              <Item label="匹配时间">
                {detail.matchedAt ? new Date(detail.matchedAt).toLocaleString() : '—'}
              </Item>
              <Item label="歌曲 ID">{detail.songId || '—'}</Item>
              <div style={{ display: 'flex', gap: 12, marginTop: 10 }}>
                <Cover url={detail.matched?.cover ?? ''} label="匹配封面" />
                <Cover url={detail.original.cover} label="原始封面" />
              </div>
              <div style={{ display: 'flex', gap: 12, marginTop: 12 }}>
                {[
                  { label: '匹配到的歌手', text: detail.matched?.artist },
                  { label: '原始 UP 主', text: detail.original.artist },
                ].map((c) => (
                  <div key={c.label} style={{ flex: 1, minWidth: 0, padding: 10, border: '1px solid var(--border)', borderRadius: 8 }}>
                    <div style={muted}>{c.label}</div>
                    <div style={{ fontSize: 14, marginTop: 6, wordBreak: 'break-all' }}>
                      {stripHtml(c.text || '') || '—'}
                    </div>
                  </div>
                ))}
              </div>
            </Block>

            <Block title="三、B 站原始信息" collapsible>
              <Item label="原始标题">{stripHtml(detail.original.title) || '—'}</Item>
              <Item label="UP 主">{stripHtml(detail.original.artist) || '—'}</Item>
              <Item label="封面">
                {detail.original.cover
                  ? <span style={{ ...muted, wordBreak: 'break-all' }}>{detail.original.cover}</span>
                  : '无'}
              </Item>
              <Item label="原始时长">
                {detail.original.duration ? formatTime(detail.original.duration) : '—'}
                {detail.original.duration > 7200 && (
                  <span style={muted}> · 疑似合集总时长，按 cid 回源取单P时长后会自动修正</span>
                )}
              </Item>
              <Item label="music_id">{detail.musicId}</Item>
              <Item label="bvid / cid / P">{detail.bvid} / {detail.cid} / P{detail.page}</Item>
            </Block>

            {detail.pendingCandidate && (
              <Block title="待确认候选（未生效）">
                <Item label="候选结果">
                  {stripHtml(detail.pendingCandidate.title ?? '') || '—'}
                  {detail.pendingCandidate.artist ? ` · ${stripHtml(detail.pendingCandidate.artist)}` : ''}
                </Item>
                <div style={muted}>搜索结果不够确定时只保留候选，不会写入生效的匹配信息；可点「信息选择」手动指定。</div>
              </Block>
            )}
          </>
        )}

        <div className="modal-actions" style={{ marginTop: 18, flexWrap: 'wrap', gap: 8 }}>
          <button className="btn ghost small" onClick={openMetaConfirm} disabled={busy}>
            <Search size={14} /> 信息选择
          </button>
          <button className="btn ghost small" onClick={clear} disabled={busy || !detail}>
            <Trash2 size={14} /> 清除匹配
          </button>
          <div style={{ flex: 1 }} />
          <button className="btn primary small" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
    {showMetaModal && (
      <TrackMetaModal
        track={track}
        onClose={() => setShowMetaModal(false)}
        onSaved={onMetaSaved}
      />
    )}
    </>
  )
}
