/**
 * @file LyricsView.tsx
 * @description 沉浸式歌词页：逐行高亮与逐字卡拉 OK、自动滚动跟随、单曲时间轴偏移、桌面歌词开关及信息选择 / 搜索入口。
 * @dependencies react, lucide-react, ../store（useAppStore）, ../utils（resolveTrackMeta）, ../../../bridge/types（DEFAULT_LYRICS_FONT_SIZE / LyricLine）, window.electronAPI（openLyricsWindow / closeLyricsWindow）
 * @usedBy App.tsx（播放器歌词按钮 / 封面点击进入）
 * @note 高亮时间 t = currentTime + lyricsOffset，点击定位需反向减偏移；手动滚动后暂停自动跟随 1.5 秒。
 */
import { useEffect, useRef } from 'react'
import { Search, Clock, Monitor, ChevronDown } from 'lucide-react'
import { useAppStore } from '../store'
import { resolveTrackMeta } from '../utils'
import { DEFAULT_LYRICS_FONT_SIZE, type LyricLine } from '../../../bridge/types'

interface LyricsViewProps {
  onClose: () => void
  onManualSearch: () => void
  onEditMeta: () => void
  seek: (time: number) => void
}

const MANUAL_PAUSE_MS = 1500   // 手动滚动后暂停自动跟随
const CENTER_BAND = 0.28       // 当前行在该中央带内时不主动滚动

export function LyricsView({ onClose, onManualSearch, onEditMeta, seek }: LyricsViewProps) {
  const {
    lyrics, lyricsLoading, lyricsOffset, currentTime, adjustLyricsOffset,
    settings, setSettings, queue, currentIndex, metaOverrides,
    resetTrackLyricsOffset,
  } = useAppStore()

  const currentTrack = queue[currentIndex]
  const meta = resolveTrackMeta(currentTrack, metaOverrides)
  const t = currentTime + lyricsOffset
  const lines = lyrics?.lines ?? []

  // 当前行 = 最后一个 time <= t 的行；t 在首行前时默认第 0 行
  let activeIndex = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= t) activeIndex = i
    else break
  }

  const scrollRef = useRef<HTMLDivElement>(null)
  const lineRefs = useRef<Array<HTMLDivElement | null>>([])
  const manualUntilRef = useRef(0)
  const scrollMode = settings.lyricsScrollMode ?? 'smooth'
  // center = 始终强制居中；smooth / instant 用中央带容差，避免频繁抖动
  const centerBand = scrollMode === 'center' ? 0 : CENTER_BAND
  const fontSize = settings.lyricsFontSize ?? DEFAULT_LYRICS_FONT_SIZE
  const showTranslation = settings.lyricsShowTranslation !== false
  const showLyrics = settings.showLyrics !== false

  // 只在“换行”时跟随一次；手动滚动后短暂让位
  useEffect(() => {
    if (activeIndex < 0 || Date.now() < manualUntilRef.current) return
    const box = scrollRef.current
    const el = lineRefs.current[activeIndex]
    if (!box || !el) return

    const boxRect = box.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    const boxCenter = boxRect.top + box.clientHeight / 2
    const elCenter = elRect.top + elRect.height / 2
    if (Math.abs(elCenter - boxCenter) <= box.clientHeight * centerBand) return

    box.scrollTo({
      top: box.scrollTop + (elCenter - boxCenter),
      behavior: scrollMode === 'instant' ? 'auto' : 'smooth',
    })
  }, [activeIndex, scrollMode, centerBand])

  const pauseAuto = () => { manualUntilRef.current = Date.now() + MANUAL_PAUSE_MS }
  // 高亮判断用 t = currentTime + lyricsOffset，故点击定位要反向减偏移，否则高亮跑偏
  const seekToLine = (line: LyricLine) => seek(Math.max(0, line.time - lyricsOffset))

  return (
      <div className="lyrics-immersive">
        <div className="lyrics-immersive-top">
          <button className="lyrics-immersive-back" onClick={onClose} title="收起歌词页">
            <ChevronDown size={20} />
          </button>
          <div className="lyrics-immersive-tools">
            <button className=""
                    onClick={onEditMeta} disabled={!currentTrack}
                    title="点击进行信息选择">
               信息选择
            </button>
            <button
                className={settings.showDesktopLyrics ? 'active' : ''}
                onClick={() => {
                  const next = !settings.showDesktopLyrics
                  setSettings({ showDesktopLyrics: next })
                  if (next) window.electronAPI.openLyricsWindow()
                  else window.electronAPI.closeLyricsWindow()
                }}
                title="桌面悬浮歌词"
            ><Monitor size={13} /> 桌面歌词</button>
            <button onClick={() => adjustLyricsOffset(-0.5)} title="歌词提前 0.5 秒">-0.5s</button>
            <button onClick={() => adjustLyricsOffset(0.5)} title="歌词延后 0.5 秒">+0.5s</button>
            <button onClick={onManualSearch} title="手动搜索歌词"><Search size={13} /> 搜索歌词</button>
          </div>
        </div>

        {/* 曲名 / 歌手：单栏居中 */}
        <div className="lyrics-immersive-head">
          <h1 className="lyrics-immersive-title">{meta.title || '暂无播放'}</h1>
          <div className="lyrics-immersive-artist">{meta.artist || '—'}</div>
        </div>

        <div
            className="lyrics-immersive-scroll"
            ref={scrollRef}
            onWheel={pauseAuto}
            onTouchStart={pauseAuto}
            onPointerDown={pauseAuto}
        >
          <div className="lyrics-space" />
          {!showLyrics ? (
              <div className="lyrics-immersive-empty">
                <p>歌词显示已关闭</p>
                <p style={{ fontSize: 12, marginTop: 10 }}>可在「设置 → 歌词」中重新开启</p>
              </div>
          ) : lyricsLoading ? (
              <div className="lyrics-immersive-empty">正在匹配歌词…</div>
          ) : lines.length ? (
              lines.map((line, i) => {
                const active = i === activeIndex
                return (
                    <div
                        key={i}
                        ref={(el) => { lineRefs.current[i] = el }}
                        className={`lyric-line${active ? ' active' : ''}`}
                        style={{ fontSize }}
                        onClick={() => seekToLine(line)}
                    >
                      {active && line.words?.length
                          ? line.words.map((w, wi) => (
                              <span key={wi} className={`word${w.time <= t ? ' sung' : ''}`}>{w.text}</span>
                          ))
                          : line.text}
                      {showTranslation && (line.translation || line.romaji) && (
                          <span className="translation">{line.translation ?? line.romaji}</span>
                      )}
                    </div>
                )
              })
          ) : (
              <div className="lyrics-immersive-empty">
                <p>无歌词</p>
                <p style={{ fontSize: 12, marginTop: 10 }}>
                  未匹配到歌词时不写入空记录；可点击顶部「信息选择」或手动搜索歌词
                </p>
              </div>
          )}
          <div className="lyrics-space" />
        </div>

        {lyricsOffset !== 0 && (
            <div className="lyrics-immersive-tip">
              <Clock size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
              单曲时间轴偏移 {lyricsOffset > 0 ? '+' : ''}{lyricsOffset.toFixed(1)}s · 
              <button onClick={() => currentTrack && resetTrackLyricsOffset(currentTrack.id)}>重置单曲</button>
            </div>
        )}
      </div>
  )
}
