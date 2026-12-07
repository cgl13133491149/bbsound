/**
 * @file TrackMetaModal.tsx
 * @description 信息选择弹窗：智能识别 / 曲库搜索挑选歌名歌手与歌词源，确认后把信息与歌词写入本地，下次播放直接复用。
 * @dependencies react, lucide-react, ../../../bridge/ipcClient（lyricsApi / metaApi / toFriendlyError）, ../store（useAppStore）, ../utils（resolveTrackMeta / subtitlesToLyrics）, ../../../bridge/types（MetaCandidate / Track / TrackMeta）
 * @usedBy App.tsx（歌词页「信息选择」）、MatchDetailModal.tsx（详情页入口）
 * @note 歌词来源唯一真相源是 lyrics 表：歌词源选项与「当前使用」只读库（list / getActive），打开弹窗不联网；仅用户点选曲库候选后按 candidate 联网取词并写 match_status=3 与完整 match_*。
 */
import { useEffect, useState } from 'react'
import { X, Search, Loader2, RotateCcw, Check, Sparkles, BadgeCheck, Disc3, Music2 } from 'lucide-react'
import { lyricsApi, metaApi, toFriendlyError } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import { resolveTrackMeta, subtitlesToLyrics } from '../utils'
import type { MetaCandidate, Track, TrackMeta } from '../../../bridge/types'

interface Props {
  onClose: () => void
  /** 指定曲目：我的歌单右键传入；不传时作用于当前播放曲目（歌词页入口） */
  track?: Track
  /** 歌单里保存 / 恢复后刷新列表 */
  onSaved?: () => void
}

const SOURCE_LABEL: Record<string, string> = {
  netease: '网易云',
  qq: 'QQ 音乐',
  kugou: '酷狗',
  manual: '手动填写',
  local: '本地歌词',
  bilibili: 'B 站字幕',
  bilibili_subtitle: 'bilibili字幕',
}

type LyricsChoice = 'qq' | 'netease' | 'kugou' | 'bilibili_subtitle' | ''

const PLATFORM_LABEL: Record<string, string> = {
  qq: 'QQ音乐歌词', netease: '网易云歌词', kugou: '酷狗歌词',
}

/** 歌词源下拉：平台项取 music.match_source 与实际生效来源的并集，另有 bilibili字幕 与 None */
function lyricsChoices(
  platform: string | undefined, hasSubtitle: boolean, effective?: LyricsChoice,
): { value: LyricsChoice; label: string; disabled: boolean }[] {
  const list: { value: LyricsChoice; label: string; disabled: boolean }[] = []
  const platforms = [platform, effective].filter(
    (p): p is 'qq' | 'netease' | 'kugou' =>
      p === 'qq' || p === 'netease' || p === 'kugou',
  )
  for (const p of platforms) {
    if (!list.some((item) => item.value === p)) {
      list.push({ value: p, label: PLATFORM_LABEL[p], disabled: false })
    }
  }
  list.push({ value: 'bilibili_subtitle', label: 'bilibili字幕', disabled: !hasSubtitle })
  list.push({ value: '', label: 'None', disabled: false })
  return list
}

/** 平台歌曲页 URL，和详情弹窗里的拼接规则保持一致 */
function platformSongUrl(platform: string, songId?: string): string {
  if (!songId) return ''
  if (platform === 'qq') return `https://y.qq.com/n/ryqq/songDetail/${songId}`
  if (platform === 'netease') return `https://music.163.com/#/song?id=${songId}`
  if (platform === 'kugou') return `https://www.kugou.com/song/#hash=${songId}`
  return ''
}

/** 没匹配到曲库候选时，封面 / 歌词来源写视频自身数据 */
function biliVideoUrl(track: Track): string {
  return `https://www.bilibili.com/video/${track.bvid}${track.page > 1 ? `?p=${track.page}` : ''}`
}

/**
 * 歌曲信息确认面板（歌词页「信息确认」按钮）。
 *
 * 解决「歌词瞎匹配 / 人名匹配不上」：
 * - 「智能识别」从 B 站标题解析歌名歌手并列出三大曲库候选（听歌识曲的轻量替代）；
 * - 选中候选后按曲库 id 精确取歌词，不再走模糊搜索；
 * - 「确认并保存」把歌曲信息与歌词一起写入本地，下次播放直接调用，不再重新匹配。
 *
 * 歌词页「信息确认」与我的歌单右键「信息确认」共用本面板：
 * 传入 track 时作用于该曲目，并把结果写进 music.match_*；不传时作用于当前播放曲目。
 */
export function TrackMetaModal({ onClose, track: targetTrack, onSaved }: Props) {
  const {
    queue, currentIndex, metaOverrides, setTrackMetaOverride,
    setLyrics, setLyricsCache, setLyricsLoading, showToast, subtitles,
  } = useAppStore()
  const track = targetTrack ?? queue[currentIndex]
  /** 歌单里改的是别的曲目：不能替换当前正在播放的歌词 / 加载状态 */
  const fromList = Boolean(targetTrack)
  const meta = resolveTrackMeta(track, metaOverrides)
  const override = track ? metaOverrides[track.id] : undefined
  const confirmed = Boolean(override && (override.confirmed || override.manual))

  const [keyword, setKeyword] = useState(`${meta.title} ${meta.artist}`.trim())
  const [title, setTitle] = useState(meta.title)
  const [artist, setArtist] = useState(meta.artist)
  const [results, setResults] = useState<MetaCandidate[]>([])
  const [picked, setPicked] = useState<MetaCandidate | null>(null)
  const [loading, setLoading] = useState(false)
  const [recognizing, setRecognizing] = useState(false)
  const [saving, setSaving] = useState(false)
  /** 库里的 match_source（曲库候选写入），决定歌词源下拉是否出现平台项 */
  const [storedMeta, setStoredMeta] = useState<TrackMeta | null>(null)
  const [lyricsChoice, setLyricsChoice] = useState<LyricsChoice>('')
  const [sourceTouched, setSourceTouched] = useState(false)
  /** 该曲歌词库里已有的来源（含非生效项），唯一决定下拉选项与取词，不联网探测 */
  const [librarySources, setLibrarySources] = useState<string[]>([])
  /** 库里当前生效歌词：「当前使用」与下拉默认值的唯一依据 */
  const [dbLyrics, setDbLyrics] = useState<{ lyric: any; source: string; confidence: number; sourceUrl: string } | null>(null)

  useEffect(() => {
    if (!track) return
    let alive = true
    // 歌词源只以数据库为准：库里已有的全部来源（含非生效项）都可选，不联网探测字幕
    lyricsApi.list(track.id)
      .then((rows) => { if (alive) setLibrarySources(rows.map((r) => r.source)) })
      .catch(() => { if (alive) setLibrarySources([]) })
    // 当前生效歌词同样只读库，避免显示内存里别首歌 / 联网搜来的歌词
    lyricsApi.getActive(track.id)
      .then((row) => { if (alive) setDbLyrics(row) })
      .catch(() => { if (alive) setDbLyrics(null) })
    metaApi.getLocal(track.id)
      .then((m) => { if (alive) setStoredMeta(m) })
      .catch(() => { if (alive) setStoredMeta(null) })
    return () => { alive = false }
  }, [track?.id, track?.bvid, track?.cid])

  /** 库里有 B 站字幕（bl_* 非 None）才点亮字幕选项，绝不联网探测 */
  const hasSubtitle = librarySources.includes('bilibili_subtitle')
  /** 平台项：优先当前选中的曲库候选，其次库里已有的 match_source */
  const platformSource = (picked?.source ?? storedMeta?.source)
  const platformChoice: LyricsChoice = platformSource === 'qq' || platformSource === 'netease' || platformSource === 'kugou'
    ? platformSource : ''
  /** 默认选中「库里实际生效」的来源，不读内存歌词、也不靠 match_source 猜 */
  const actualSource = String(dbLyrics?.source ?? dbLyrics?.lyric?.source ?? '')
  const actualChoice: LyricsChoice =
    actualSource === 'bilibili' || actualSource === 'bilibili_subtitle' ? 'bilibili_subtitle'
      : actualSource === 'qq' || actualSource === 'netease' || actualSource === 'kugou' ? actualSource
        : ''
  const choices = lyricsChoices(platformChoice, hasSubtitle, actualChoice)

  /** 默认选中库里生效来源；用户手动改过就不再覆盖 */
  useEffect(() => {
    if (sourceTouched) return
    setLyricsChoice(actualChoice || platformChoice || (hasSubtitle ? 'bilibili_subtitle' : ''))
  }, [sourceTouched, actualChoice, platformChoice, hasSubtitle])

  if (!track) return null

  const showResults = (list: MetaCandidate[]) => {
    setResults(list)
    if (!list.length) showToast('没有找到匹配的曲目，可直接手动填写歌名 / 歌手', 'info')
  }

  /** 智能识别：解析 B 站标题 → 三源曲库候选 */
  const smartRecognize = async () => {
    setRecognizing(true)
    try {
      const info = await lyricsApi.smartRecognize(track.title)
      if (info.title) setTitle(info.title)
      if (info.artist) setArtist(info.artist)
      setKeyword(`${info.title} ${info.artist}`.trim())
      showResults(info.candidates ?? [])
      showToast(info.title ? `已识别为「${info.title}」` : '未识别到明确歌名，请手动搜索', 'success')
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setRecognizing(false)
    }
  }

  const search = async () => {
    if (!keyword.trim()) return
    setLoading(true)
    try {
      showResults(await lyricsApi.searchMeta(keyword.trim()))
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setLoading(false)
    }
  }

  const pick = (c: MetaCandidate) => {
    setPicked(c)
    setTitle(c.title)
    setArtist(c.artist)
    // 曲库候选写 match_*，同时默认选中该平台歌词
    if (c.source === 'qq' || c.source === 'netease' || c.source === 'kugou') {
      setLyricsChoice(c.source)
      setSourceTouched(true)
    }
  }

  /** 把歌词（或字幕兜底）与信息一起落盘；歌单入口不改当前播放的歌词 */
  const commit = (lyrics: any) => {
    const gs = useAppStore.getState()
    // 从歌单入口改的恰好是正在播放那首，也要立刻换掉屏幕上的歌词
    if (!fromList || gs.queue[gs.currentIndex]?.id === track.id) gs.setLyrics(lyrics)
    gs.setLyricsCache(track.id, lyrics)
  }

  /** 按用户选的歌词来源取词并写进 lyrics 表；只读库，联网仅限用户点选的曲库候选 */
  const persistLyrics = async (choice: LyricsChoice): Promise<{
    lyrics: any
    lyricsSource: string
    lyricsSourceUrl: string
    songId: string
    /** 库里没有该来源歌词，需用户点「曲库候选」搜索 */
    noData?: boolean
  }> => {
    const videoUrl = biliVideoUrl(track)
    const empty = () => ({ lyrics: null, lyricsSource: '', lyricsSourceUrl: '', songId: '', noData: true })
    if (!choice) {
      await lyricsApi.clear(track.id)
      return { lyrics: null, lyricsSource: '', lyricsSourceUrl: '', songId: '' }
    }
    // ① B 站字幕：只读 bl_* 槽，不联网抓
    if (choice === 'bilibili_subtitle') {
      const stored = await lyricsApi.bySource(track.id, 'bilibili_subtitle').catch(() => null)
      if (!stored?.lyric?.lines?.length) return empty()
      return { lyrics: stored.lyric, lyricsSource: 'bilibili_subtitle', lyricsSourceUrl: videoUrl, songId: '' }
    }

    // ② 平台歌词：只复用库里已有的 source_*，绝不联网模糊搜索
    const pickedForSource = picked?.source === choice ? picked : null
    if (!pickedForSource) {
      const storedSource = librarySources.includes(choice) ? choice
        : librarySources.includes('search') ? 'search' : ''
      if (storedSource) {
        const stored = await lyricsApi.bySource(track.id, storedSource).catch(() => null)
        if (stored?.lyric?.lines?.length) {
          // 自动搜索歌词记为 search 时，按用户选的平台补记一条，详情才能显示对应来源
          if (storedSource !== choice) {
            await window.electronAPI.saveSearchLyrics(
              track.id, stored.lyric, 0.95, choice, stored.songId, stored.sourceUrl,
            )
          }
          return {
            lyrics: stored.lyric,
            lyricsSource: choice,
            lyricsSourceUrl: stored.sourceUrl || platformSongUrl(choice, stored.songId),
            songId: stored.songId,
          }
        }
      }
      // 库里没有该来源歌词：不联网，提示用户点「曲库候选」搜索
      return empty()
    }

    // ③ 用户明确选中曲库候选：才允许联网按候选 songId 精确取词
    const candidate = pickedForSource
    const lyrics = await lyricsApi.byCandidate(candidate).catch(() => null)
    if (!lyrics?.lines?.length) return empty()
    const songUrl = platformSongUrl(choice, candidate.songId)
    // 平台名 / 歌曲 ID / 歌曲链接一并写进 lyrics 表，详情弹窗直接读库
    await window.electronAPI.saveSearchLyrics(
      track.id, lyrics, 1, choice, candidate.songId, songUrl,
    )
    return { lyrics, lyricsSource: choice, lyricsSourceUrl: songUrl, songId: candidate.songId }
  }

  const save = async () => {
    if (!title.trim()) return showToast('歌名不能为空', 'error')
    setSaving(true)
    if (!fromList) setLyricsLoading(true)
    const next: TrackMeta = {
      title: title.trim(),
      artist: artist.trim(),
      source: picked?.source ?? 'bilibili',
      songId: picked?.songId,
      cover: picked?.cover ?? meta.cover,
      manual: true,
      confirmed: true,
    }
    try {
      // 按用户选择的来源取词并直接写进 SQLite（不是只放渲染层缓存）
      const {
        lyrics, lyricsSource, lyricsSourceUrl, songId, noData,
      } = await persistLyrics(lyricsChoice)
      const platformSongId = picked?.songId ?? songId
      if (platformSongId) next.songId = platformSongId
      // 选了曲库候选就写匹配来源；没选候选就写 B 站视频自身数据
      // 歌词来源只由 lyrics 表决定，persistLyrics 已经写好，这里不再往 music 表传
      const coverSource = picked?.source ?? 'bilibili'
      const sources = {
        coverSource,
        coverSourceUrl: picked
          ? platformSongUrl(coverSource, platformSongId) || (next.cover ?? '')
          : biliVideoUrl(track),
      }
      await metaApi.edit(track.id, {
        edit: { title: next.title, artist: next.artist, cover: next.cover ?? '' },
        candidate: picked,
        sources,
      })
      // 明确选中的来源禁用其他候选，播放时不会再被 B 站字幕抢走
      if (lyricsSource) await lyricsApi.select(track.id, lyricsSource)
      onSaved?.()
      setTrackMetaOverride(track.id, next)
      commit(lyrics)
      showToast(
        noData ? '信息已保存，但库中没有该来源歌词；请点「曲库候选」搜索后再保存'
          : lyrics ? '信息已选择并保存到本地，下次播放直接调用'
            : '信息已保存（歌词选 None）',
        noData ? 'info' : lyrics ? 'success' : 'info',
      )
      onClose()
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally {
      setSaving(false)
      if (!fromList) setLyricsLoading(false)
    }
  }

  const restore = async () => {
    setSaving(true)
    if (!fromList) setLyricsLoading(true)
    try {
      setTrackMetaOverride(track.id, null)
      setLyricsCache(track.id, null)
      // 信息确认的来源与歌词已写进 SQLite，恢复时一并清掉
      await metaApi.clear(track.id)
      await lyricsApi.clear(track.id)
      onSaved?.()
      if (!fromList) {
        const lyrics = await window.electronAPI.getLyrics(track.title, '', false)
        setLyrics(lyrics)
      }
      showToast('已恢复 B 站原始信息并清除本地记忆', 'success')
      onClose()
    } catch (error) {
      if (!fromList) setLyrics(subtitles.length ? subtitlesToLyrics(subtitles) : null)
      showToast(toFriendlyError(error), 'error')
      onClose()
    } finally {
      setSaving(false)
      if (!fromList) setLyricsLoading(false)
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal meta-modal" onClick={(e) => e.stopPropagation()} style={{ width: 660, maxHeight: '88vh', overflowY: 'auto' }}>
        <div className="meta-modal-head">
          <div>
            <h2>信息选择</h2>
            <p className="desc">
              智能识别、曲库挑选或直接手写都可以；确认后信息与歌词写入本地，下次播放直接调用。
            </p>
          </div>
          <button className="btn ghost small" onClick={onClose} title="关闭"><X size={16} /></button>
        </div>

        <div className={`info-status ${confirmed ? 'confirmed' : ''}`}>
          {confirmed ? <BadgeCheck size={15} /> : <Disc3 size={15} />}
          <span>
            {confirmed
              ? `已确认并保存到本地${dbLyrics?.lyric?.lines?.length ? '（含歌词）' : ''}`
              : '当前为自动匹配 / B 站原始信息，尚未确认'}
          </span>
          {confirmed && <span className="info-source">{SOURCE_LABEL[override?.source ?? ''] ?? override?.source}</span>}
        </div>

        <div className="meta-original">
          <span className="meta-original-tag">B 站原始</span>
          {track.title} · {track.artist || '未知歌手'}
        </div>

        <div className="meta-block">
          <div className="meta-block-title">使用的歌曲信息</div>
          <div className="meta-field-grid">
            <div className="field">
              <label>使用的歌曲名</label>
              <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="歌曲名" />
            </div>
            <div className="field">
              <label>使用的歌手名</label>
              <input value={artist} onChange={(e) => setArtist(e.target.value)} placeholder="歌手名（可留空）" />
            </div>
          </div>
        </div>

        <div className="meta-block">
          <div className="meta-block-title"><Music2 size={14} /> 歌词源</div>
          <select
            value={lyricsChoice}
            onChange={(e) => { setLyricsChoice(e.target.value as LyricsChoice); setSourceTouched(true) }}
          >
            {choices.map((c) => (
              <option key={c.value} value={c.value} disabled={c.disabled}>{c.label}</option>
            ))}
          </select>
          <div className="meta-hint">
            当前使用：{dbLyrics?.lyric?.lines?.length
              ? `${SOURCE_LABEL[dbLyrics.source] ?? dbLyrics.source} · ${dbLyrics.lyric.lines.length} 行`
              : '暂无歌词（以数据库为准）'}
             · 当前选择：{lyricsChoice === 'bilibili_subtitle' ? 'bilibili字幕'
              : lyricsChoice ? PLATFORM_LABEL[lyricsChoice] : 'None'}
          </div>
        </div>

        <div className="meta-block">
          <div className="meta-block-title"><Sparkles size={14} /> 曲库候选</div>
          <div className="meta-search-row">
            <button className="btn ghost" onClick={smartRecognize} disabled={recognizing || loading} title="从 B 站标题解析歌名歌手并检索曲库">
              {recognizing ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />} 智能识别
            </button>
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && search()}
              placeholder="搜索曲库（歌名 歌手）"
            />
            <button className="btn primary" onClick={search} disabled={loading || recognizing}>
              {loading ? <Loader2 size={15} className="spin" /> : <Search size={15} />} 搜索
            </button>
          </div>

          <div className="meta-results">
            {results.map((c, i) => (
              <button
                key={`${c.source}-${c.songId}-${i}`}
                className={`nav-item meta-result ${picked === c ? 'active' : ''}`}
                onClick={() => pick(c)}
              >
                <span className={`meta-source src-${c.source}`}>{SOURCE_LABEL[c.source]}</span>
                <span style={{ flex: 1, textAlign: 'left', minWidth: 0 }}>
                  <span style={{ fontSize: 14 }}>{c.title}</span>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 8 }}>{c.artist}</span>
                  {c.original === false && <span className="meta-cover-tag">非原唱</span>}
                </span>
                {picked === c && <Check size={15} />}
              </button>
            ))}
            {(loading || recognizing) && <div className="spinner" />}
            {!loading && !recognizing && results.length === 0 && (
              <p className="meta-hint" style={{ padding: '10px 0' }}>
                点「智能识别」自动解析标题，或输入关键词搜索三大曲库（此处是唯一联网取词入口）；选中的候选写入曲库匹配结果（match_*，手动确认），上方手写的名字只作为实际使用的歌曲名 / 歌手名。
              </p>
            )}
          </div>
        </div>

        <div className="modal-actions">
          <button className="btn ghost" onClick={restore} disabled={saving}>
            <RotateCcw size={14} /> 恢复原始信息
          </button>
          <div style={{ flex: 1 }} />
          <button className="btn ghost" onClick={onClose}>取消</button>
          <button className="btn primary" onClick={save} disabled={saving}>
            {saving ? <Loader2 size={15} className="spin" /> : <><BadgeCheck size={15} /> 确认并保存</>}
          </button>
        </div>
      </div>
    </div>
  )
}
