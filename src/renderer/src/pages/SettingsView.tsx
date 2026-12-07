/**
 * @file SettingsView.tsx
 * @description 设置页面：顶部横排菜单（界面与启动 / 播放与音质 / 歌词 / 匹配 / 网络与快捷键 / 数据与备份 / 账号），点一个只显示对应面板；含五档音质选择、主题跟随系统、快捷键录制、匹配规则编辑与备份导出导入。
 * @dependencies react, lucide-react, ../../../bridge/ipcClient（backupApi / biliApi / matchConfigApi / metaApi / storeApi / windowApi / toFriendlyError）, ../store（useAppStore）, ../../../bridge/types（AppSettings / AppHotkeys / AudioQuality / Backup* / CacheStats / DirStatus / Import* / ListFields / LyricsPlatform 等）
 * @usedBy App.tsx（导航「设置」页，onLogout 触发退出登录确认）
 * @note 192k / 杜比 / Hi-Res 需大会员，否则自动降级；导出含登录 Cookie 时二次确认，导入完成后自动重启；表单控件在失焦 / 回车 / 松手后才提交，避免受控值打断输入。
 */
import { useEffect, useState } from 'react'
import {
  Settings as SettingsIcon, Palette, Music2, Mic2 as LyricsIcon, Monitor,
  Database, Gauge, Download, Upload, Trash2, Check, FolderOpen, RefreshCw,
  Plus, X, RotateCcw, AlertTriangle,
} from 'lucide-react'
import {
  backupApi, biliApi, matchConfigApi, metaApi, storeApi, toFriendlyError, windowApi,
} from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import {
  AUDIO_QUALITY_TIERS,
  DEFAULT_LYRICS_CONFIDENCE_THRESHOLD,
  DEFAULT_LYRICS_FONT_SIZE,
  DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD,
  DEFAULT_MATCH_PENDING_THRESHOLD,
  type AppHotkeys,
  type AppSettings,
  type AudioQuality,
  type BackupManifest,
  type BackupSelection,
  type CacheStats,
  type DirStatus,
  type ImportReport,
  type ImportStrategy,
  type ListFields,
  type LyricsPlatform,
} from '../../../bridge/types'

interface SettingsViewProps {
  onLogout: () => void
}

/** 匹配优先提取规则的表单结构 */
interface MatchPriorityRule {
  id: string
  pattern: string
  action: 'extract_title' | 'split_title_artist' | 'remove'
  confidence: 'high' | 'medium' | 'low'
  description: string
}
/** 匹配清洗配置的表单结构：噪声词 / 优先规则 / 白名单三段 */
interface MatchConfig {
  noise: { schema_version: number; words: string[] }
  priority: { schema_version: number; rules: MatchPriorityRule[] }
  artists: { schema_version: number; artists: string[] }
}

/** 备份勾选项默认：业务数据（歌单/匹配/歌词）+ 配置全选，敏感数据（Cookie/用户信息）不选 */
const DEFAULT_SELECTION: BackupSelection = {
  playlists: true, music: true, lyrics: true,
  matchRules: true, userInfo: false,
}

/** 顶部横排菜单项：key + 标题 + 图标，点选后只渲染对应面板 */
const SETTINGS_MENU = [
  { key: 'interface', label: '界面与启动', icon: Palette },
  { key: 'playback', label: '播放与音质', icon: Music2 },
  { key: 'lyrics', label: '歌词', icon: LyricsIcon },
  { key: 'match', label: '匹配', icon: Monitor },
  { key: 'network', label: '网络与快捷键', icon: Gauge },
  { key: 'data', label: '数据与备份', icon: Database },
  { key: 'account', label: '账号', icon: SettingsIcon },
] as const
type SettingsMenuKey = typeof SETTINGS_MENU[number]['key']

/** chips 编辑器：列表 + 输入框 + 增删 */
function ChipsEditor({ items, onChange, placeholder }: {
  items: string[]
  onChange: (next: string[]) => void
  placeholder?: string
}) {
  const [draft, setDraft] = useState('')
  const add = () => {
    // 支持一次输入多个：用 + / ＋ 分隔，自动去重
    const words = draft.split(/[+＋]/).map((x) => x.trim()).filter(Boolean)
    if (!words.length) return
    const next = [...items]
    for (const word of words) if (!next.includes(word)) next.push(word)
    if (next.length !== items.length) onChange(next)
    setDraft('')
  }
  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {items.map((item, i) => (
          <span key={`${item}-${i}`} className="chip">
            {item}
            <button onClick={() => onChange(items.filter((_, j) => j !== i))} title="删除">
              <X size={12} />
            </button>
          </span>
        ))}
        {!items.length && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>暂无内容</span>}
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          value={draft}
          placeholder={placeholder ?? '输入后回车添加，多个用 + 分隔'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add() } }}
          style={{ flex: 1 }}
        />
        <button className="btn ghost small" onClick={add}><Plus size={13} /> 添加</button>
      </div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
        多个词用 + 分隔，例如 <code>4K+1080P+有字</code>；重复词会自动跳过。
      </div>
    </div>
  )
}

/** 通用开关：选中后立即写本地状态，由 settings:save 回读确认，不会回弹 */
function Switch({ checked, onChange, disabled, onLabel = '已开启', offLabel = '关闭' }: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  onLabel?: string
  offLabel?: string
}) {
  return (
    <button className={`btn small ${checked ? 'primary' : 'ghost'}`} disabled={disabled}
      onClick={() => onChange(!checked)}>
      {checked ? <><Check size={14} /> {onLabel}</> : offLabel}
    </button>
  )
}

/** 数值输入：失焦 / 回车提交，避免输入过程中被受控 value 打断 */
function NumberField({ value, onChange, min, max, step = 1, suffix }: {
  value: number
  onChange: (n: number) => void
  min: number
  max: number
  step?: number
  suffix?: string
}) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    const n = Number(draft)
    if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)))
    else setDraft(String(value))
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <input type="number" value={draft} min={min} max={max} step={step}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); commit(); e.currentTarget.blur() }
        }}
        style={{ width: 92 }} />
      {suffix && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{suffix}</span>}
    </div>
  )
}

/** 文本框：输入只改本地 draft，失焦 / 回车才提交，保证可正常选中与复制文本 */
function TextField({ value, onChange, placeholder, width = 220 }: {
  value: string
  onChange: (s: string) => void
  placeholder?: string
  width?: number
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => onChange(draft)
  return (
    <input value={draft} placeholder={placeholder} style={{ width }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); e.currentTarget.blur() }
      }} />
  )
}

/** 滑杆：拖动只改本地 draft，松手 / 触屏结束才提交，避免受控 value 把滑块弹回 */
function SliderField({ value, onChange, min, max, step, format }: {
  value: number
  onChange: (n: number) => void
  min: number
  max: number
  step: number
  format: (n: number) => string
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => onChange(draft)
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <input type="range" min={min} max={max} step={step} value={draft}
        onChange={(e) => setDraft(Number(e.target.value))}
        onMouseUp={commit} onTouchEnd={commit} onKeyUp={commit}
        style={{ width: 130 }} />
      <span style={{ fontSize: 13, minWidth: 40 }}>{format(draft)}</span>
    </div>
  )
}

/** 五档音质滑杆：拖动或点击档位标签均可切换 */
function QualitySlider({ value, onChange }: {
  value: AudioQuality
  onChange: (q: AudioQuality) => void
}) {
  const index = Math.max(0, AUDIO_QUALITY_TIERS.findIndex((t) => t.value === value))
  const current = AUDIO_QUALITY_TIERS[index]
  return (
    <div className="quality-picker">
      <div className="quality-current">
        <strong>{current.label}</strong>
        <span>{current.desc}</span>
      </div>
      <input
        className="quality-range"
        type="range"
        min={0}
        max={AUDIO_QUALITY_TIERS.length - 1}
        step={1}
        value={index}
        aria-label="音质档位"
        onChange={(e) => onChange(AUDIO_QUALITY_TIERS[Number(e.target.value)].value)}
      />
      <div className="quality-ticks">
        {AUDIO_QUALITY_TIERS.map((t, i) => (
          <button key={t.value} type="button"
            className={`quality-tick ${i === index ? 'active' : ''}`}
            title={t.desc}
            onClick={() => onChange(t.value)}>{t.label}</button>
        ))}
      </div>
    </div>
  )
}

/** 版式组件必须在模块级定义：写在页面组件内部会因父级重渲染被反复卸载，导致输入框选中即失效 */
function Section({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div style={{ background: 'var(--bg-panel)', border: '1px solid var(--border)', borderRadius: 12, padding: 20, marginBottom: 16 }}>
      <h2 style={{ fontSize: 15, marginBottom: 18, display: 'flex', alignItems: 'center', gap: 8 }}>{icon} {title}</h2>
      {children}
    </div>
  )
}

/** 设置行：左侧标签与说明 + 右侧控件 */
function Row({ label, desc, children }: { label: string; desc?: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 0', borderTop: '1px solid var(--border)' }}>
      <div>
        <div style={{ fontSize: 14 }}>{label}</div>
        {desc && <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>{desc}</div>}
      </div>
      <div>{children}</div>
    </div>
  )
}

/** 快捷键录制：点击后按下组合键（如 Ctrl+Alt+P），生成 Electron accelerator */
function ShortcutCapture({ value, onChange, disabled }: {
  value: string
  onChange: (acc: string) => void
  disabled?: boolean
}) {
  const [listening, setListening] = useState(false)
  const mods: { key: 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'; label: string }[] = [
    { key: 'ctrlKey', label: 'CommandOrControl' },
    { key: 'shiftKey', label: 'Shift' },
    { key: 'altKey', label: 'Alt' },
    { key: 'metaKey', label: 'Super' },
  ]
  const keyName = (e: React.KeyboardEvent<HTMLInputElement>): string => {
    const k = e.key
    if (/^[a-z]$/i.test(k)) return k.toUpperCase()
    if (/^[0-9]$/.test(k)) return k
    if (k === ' ') return 'Space'
    if (k.startsWith('Arrow')) return k.slice(5)
    if (/^F\d{1,2}$/.test(k)) return k
    return k.length === 1 ? k.toUpperCase() : k
  }
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input
        readOnly
        disabled={disabled}
        value={listening ? '请按下组合键…' : (value || '未设置')}
        placeholder="点击后按组合键"
        onFocus={() => setListening(true)}
        onBlur={() => setListening(false)}
        onKeyDown={(e) => {
          e.preventDefault()
          if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return
          const parts = mods.filter((m) => Boolean(e[m.key])).map((m) => m.label)
          parts.push(keyName(e))
          onChange(parts.join('+'))
          setListening(false)
          e.currentTarget.blur()
        }}
        style={{ width: 190, textAlign: 'center' }}
      />
      {value && <button className="btn ghost small" onClick={() => onChange('')} title="清除快捷键"><X size={12} /></button>}
    </div>
  )
}

export function SettingsView({ onLogout }: SettingsViewProps) {
  // 只订阅用到的字段：whole-store 订阅会被 currentTime 每秒触发，造成输入框失焦
  const settings = useAppStore((s) => s.settings)
  const setSettings = useAppStore((s) => s.setSettings)
  const showToast = useAppStore((s) => s.showToast)
  const user = useAppStore((s) => s.user)
  const [cdnResults, setCdnResults] = useState<{ node: string; latency: number }[]>([])
  const [testing, setTesting] = useState(false)
  const [version, setVersion] = useState('')
  const [dirStatus, setDirStatus] = useState<DirStatus | null>(null)
  const [needRestart, setNeedRestart] = useState(false)
  /** 主进程 nativeTheme 报告的系统明暗，用于「跟随系统」诊断 */
  const [systemDark, setSystemDark] = useState<boolean | null>(null)

  // 匹配规则表单
  const [matchCfg, setMatchCfg] = useState<MatchConfig | null>(null)
  const [matchTab, setMatchTab] = useState<'noise' | 'priority' | 'artists'>('noise')
  const [matchDirty, setMatchDirty] = useState(false)
  /** 清洗规则弹窗开关：规则内容原为匹配页内嵌区块，改为点击入口后弹出 */
  const [showCleanRules, setShowCleanRules] = useState(false)

  // 备份
  const [backupSel, setBackupSel] = useState<BackupSelection>(DEFAULT_SELECTION)
  const [importSel, setImportSel] = useState<BackupSelection>(DEFAULT_SELECTION)
  const [importStrategy, setImportStrategy] = useState<ImportStrategy>('merge')
  const [pendingImport, setPendingImport] = useState<{
    filePath: string; manifest: BackupManifest; files: Record<string, string>
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [activeMenu, setActiveMenu] = useState<SettingsMenuKey>('interface')
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null)
  /** 批量重新匹配进度 */
  const [batch, setBatch] = useState<{
    total: number; done: number; updated: number; failed: number; status: string
  } | null>(null)
  const [matchCacheCount, setMatchCacheCount] = useState(0)

  useEffect(() => { windowApi.getVersion().then(setVersion).catch(() => {}) }, [])
  useEffect(() => { windowApi.getDirStatus().then(setDirStatus).catch(() => {}) }, [])
  useEffect(() => {
    const api = window.electronAPI
    if (typeof api.isSystemDark !== 'function') return
    void api.isSystemDark().then(setSystemDark).catch(() => setSystemDark(null))
    const off = api.onSystemThemeChange?.(setSystemDark)
    return () => off?.()
  }, [])
  useEffect(() => { matchConfigApi.get().then(setMatchCfg).catch(() => {}) }, [])
  // 清洗规则弹窗：Esc 关闭，与通用弹窗行为一致
  useEffect(() => {
    if (!showCleanRules) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShowCleanRules(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showCleanRules])
  useEffect(() => { backupApi.defaults().then(setBackupSel).catch(() => {}) }, [])
  useEffect(() => {
    windowApi.getCacheStats().then(setCacheStats).catch(() => {})
  }, [settings.cacheSizeMB])
  useEffect(() => { metaApi.getMatchCacheSize().then(setMatchCacheCount).catch(() => {}) }, [])
  useEffect(() => metaApi.onBatchProgress((p) => setBatch(p)), [])

  const update = (partial: Partial<AppSettings>) => {
    setSettings(partial)
    if (partial.hotkeys) {
      windowApi.setHotkeys(partial.hotkeys)
        .then((failed) => {
          if (failed?.length) showToast(`快捷键被占用：${failed.join('、')}`, 'error')
        })
        .catch(() => {})
    }
  }

  /** 未登录或非大会员：高音质相关项置灰并显示「需大会员」 */
  const vipOnly = !user?.isLogin || !user.vip
  const platformLabel: Record<LyricsPlatform, string> = {
    netease: '网易云', qq: 'QQ音乐', kugou: '酷狗',
  }

  const patchListField = (key: keyof ListFields, checked: boolean) => {
    const cur: ListFields = settings.listFields ?? { title: true, artist: true, duration: true }
    update({ listFields: { ...cur, [key]: checked } })
  }

  /** 优先平台排序：上移 / 下移，靠前优先，同名去重时保留靠前来源 */
  const movePlatform = (index: number, dir: -1 | 1) => {
    const cur = settings.lyricsSourcePriority ?? ['qq', 'netease', 'kugou']
    const next = [...cur]
    const j = index + dir
    if (j < 0 || j >= next.length) return
    ;[next[index], next[j]] = [next[j], next[index]]
    update({ lyricsSourcePriority: next as LyricsPlatform[] })
  }

  const startBatch = async (mode: 'unmatched' | 'lowConfidence') => {
    setBatch({ total: 0, done: 0, updated: 0, failed: 0, status: 'running' })
    try {
      const r = await metaApi.batchRematch(mode)
      setBatch({ ...r, status: r.cancelled ? 'cancelled' : 'done' })
      showToast(`批量重匹配结束：更新 ${r.updated} 首，失败 ${r.failed} 首`, 'success')
    } catch (error) {
      setBatch(null)
      showToast(toFriendlyError(error), 'error')
    }
  }

  const clearMatchCache = async () => {
    try {
      const n = await metaApi.clearMatchCache()
      setMatchCacheCount(0)
      showToast(`已清除 ${n} 条曲库搜索缓存`, 'success')
    } catch (error) { showToast(toFriendlyError(error), 'error') }
  }

  const testCdn = async () => {
    setTesting(true)
    try {
      setCdnResults(await biliApi.testCdn())
      showToast('CDN 测速完成', 'success')
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally { setTesting(false) }
  }

  /* ---------- 匹配规则 ---------- */
  const reloadMatch = async () => {
    try {
      setMatchCfg(await matchConfigApi.get())
      setMatchDirty(false)
      showToast('已重新加载匹配规则', 'success')
    } catch (error) { showToast(toFriendlyError(error), 'error') }
  }

  const saveMatch = async () => {
    if (!matchCfg) return
    setBusy(true)
    try {
      const saved = await matchConfigApi.saveStructured(matchTab, (matchCfg as any)[matchTab])
      setMatchCfg(saved)
      setMatchDirty(false)
      showToast(`${tabLabel(matchTab)}已保存并生效`, 'success')
    } catch (error) {
      showToast(toFriendlyError(error), 'error')
    } finally { setBusy(false) }
  }

  const resetMatch = async () => {
    try {
      const saved = await matchConfigApi.reset(matchTab)
      setMatchCfg(saved)
      setMatchDirty(false)
      showToast(`${tabLabel(matchTab)}已恢复默认`, 'success')
    } catch (error) { showToast(toFriendlyError(error), 'error') }
  }

  const patchMatch = (patch: Partial<MatchConfig>) => {
    setMatchCfg((prev) => prev ? { ...prev, ...patch } : prev)
    setMatchDirty(true)
  }

  /* ---------- 备份导出 / 导入 ---------- */
  const doExport = async () => {
    // 用户信息（含 Cookie）属于敏感项，勾选导出时二次确认
    if (backupSel.userInfo && !window.confirm(
      '备份将包含 B 站登录 Cookie 等敏感凭据，确认继续导出？\n\n导出的 ZIP 请勿外传或上传网盘。',
    )) return
    setBusy(true)
    try {
      const path = await backupApi.export(backupSel)
      if (path) showToast(`备份已导出：${path}`, 'success')
      if (backupSel.userInfo) showToast('备份包含 Cookie 等敏感凭据，请妥善保管，不要外传', 'error')
    } catch (error) { showToast(toFriendlyError(error), 'error') }
    finally { setBusy(false) }
  }

  const doPickImport = async () => {
    setBusy(true)
    try {
      const picked = await backupApi.pickImport()
      if (picked) {
        setPendingImport(picked)
        setImportSel(DEFAULT_SELECTION)
      }
    } catch (error) { showToast(toFriendlyError(error), 'error') }
    finally { setBusy(false) }
  }

  const doImport = async () => {
    if (!pendingImport) return
    setBusy(true)
    try {
      const report: ImportReport = await backupApi.apply(
        pendingImport.files, importSel, importStrategy, pendingImport.manifest,
      )
      const total = Object.values(report.imported).reduce((a, b) => a + b, 0)
      setPendingImport(null)
      // 刷新内存状态
      const [playlists, records] = await Promise.all([storeApi.getPlaylists(), storeApi.getRecords()])
      useAppStore.getState().setPlaylists(playlists)
      useAppStore.setState({ records })
      // 导入后重启，确保内存状态与 SQLite / 磁盘缓存完全一致
      showToast(`导入完成：成功 ${total} 项，跳过 ${Object.values(report.skipped).reduce((a, b) => a + b, 0)} 项；正在重启…`, 'success')
      setTimeout(() => windowApi.restartApp(), 900)
    } catch (error) { showToast(toFriendlyError(error), 'error') }
    finally { setBusy(false) }
  }

  return (
    <div className="page settings-page" style={{ maxWidth: 760 }}>
      <div className="page-fixed">
        <div className="page-header">
          <div>
            <h1 className="page-title">设置</h1>
            <p className="page-subtitle">BBSound v{version}</p>
          </div>
        </div>
        <div className="tabs settings-menu">
          {SETTINGS_MENU.map(({ key, label, icon: Icon }) => (
            <button key={key}
              className={`tab ${activeMenu === key ? 'active' : ''}`}
              onClick={() => setActiveMenu(key)}>
              <Icon size={14} /> {label}
            </button>
          ))}
        </div>
      </div>

      <div className="page-scroll">
        {dirStatus?.fallback && (
          <div className="dir-warning">
            <AlertTriangle size={16} />
            <span>{dirStatus.error}</span>
          </div>
        )}

        {activeMenu === 'interface' && (
        <Section icon={<Palette size={17} color="var(--accent)" />} title="界面与启动">
          <div className="settings-group">
            <div className="settings-group-title">① 外观</div>
            <Row label="主题模式" desc={settings.theme === 'system'
              ? `跟随系统 · 当前系统：${systemDark === null ? '读取中…' : systemDark ? '深色' : '浅色'}`
              : '浅色 / 深色 / 跟随系统'}>
              <div style={{ display: 'flex', gap: 6 }}>
                {(['light', 'dark', 'system'] as const).map((t) => (
                  <button key={t} className={`btn small ${settings.theme === t ? 'primary' : 'ghost'}`}
                    onClick={() => update({ theme: t })}>
                    {t === 'light' ? '浅色' : t === 'dark' ? '深色' : '跟随系统'}
                  </button>
                ))}
              </div>
            </Row>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">② 启动与列表</div>
            <Row label="启动时恢复上次歌单" desc="只回到上次浏览的歌单视图，不恢复播放进度或歌曲">
              <Switch checked={settings.startupRestorePlaylist !== false}
                onChange={(v) => update({ startupRestorePlaylist: v })} />
            </Row>
            <Row label="启动最小化到托盘" desc="启动后主窗口隐藏、继续后台播放；托盘图标与菜单始终可用">
              <Switch checked={Boolean(settings.startupMinimizeToTray)}
                onChange={(v) => update({ startupMinimizeToTray: v })} />
            </Row>
            <Row label="歌曲列表显示字段" desc="来源与匹配状态已移到「匹配信息详情」，行内只保留这三项">
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {([
                  ['title', '标题'], ['artist', '歌手'], ['duration', '时长'],
                ] as [keyof ListFields, string][]).map(([key, label]) => (
                  <button key={key} className={`btn small ${settings.listFields?.[key] !== false ? 'primary' : 'ghost'}`}
                    onClick={() => patchListField(key, settings.listFields?.[key] === false)}>
                    {settings.listFields?.[key] !== false && <Check size={13} />} {label}
                  </button>
                ))}
              </div>
            </Row>
            <Row label="我的歌单封面优先用匹配封面" desc="关闭后我的歌单也使用 B 站原始封面">
              <Switch checked={settings.myPlaylistMatchCoverFirst !== false}
                onChange={(v) => update({ myPlaylistMatchCoverFirst: v })} />
            </Row>
            <div className="settings-note">
              收藏夹 / 订阅合集始终使用 B 站原始标题、UP 主与封面；封面缓存与音源缓存共用下方同一个「媒体缓存上限」。
            </div>
          </div>
        </Section>
        )}

        {activeMenu === 'playback' && (
        <Section icon={<Music2 size={17} color="var(--accent)" />} title="播放与音质">
          <div className="settings-group">
            <div className="settings-group-title">① 音质</div>
            <Row label="播放音质" desc={vipOnly
              ? '192k 及以上需要大会员；当前未登录或非大会员时会自动降级到可用档位'
              : '选择更高档位后，若该视频没有对应音轨会自动使用较低档位'}>
              <QualitySlider value={settings.audioQuality}
                onChange={(q) => update({ audioQuality: q })} />
            </Row>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">② 音量</div>
            <Row label="默认音量" desc="未开启音量记忆时，每次启动固定使用该音量">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input type="range" min={0} max={100} step={5}
                  value={Math.round((settings.defaultVolume ?? 0.5) * 100)}
                  onChange={(e) => update({ defaultVolume: Number(e.target.value) / 100 })}
                  style={{ width: 130 }} />
                <span style={{ fontSize: 13, minWidth: 34 }}>{Math.round((settings.defaultVolume ?? 0.5) * 100)}%</span>
              </div>
            </Row>
            <Row label="音量记忆" desc="下次启动恢复上次退出时的音量；关闭则固定用默认音量">
              <Switch checked={settings.rememberVolume !== false}
                onChange={(v) => update({ rememberVolume: v })} />
            </Row>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">③ 播放行为</div>
            <Row label="播放模式" desc="顺序 / 列表循环 / 单曲循环 / 随机">
              <div style={{ display: 'flex', gap: 6 }}>
                {([['sequence', '顺序'], ['loop', '列表循环'], ['single', '单曲循环'], ['shuffle', '随机']] as const).map(([m, label]) => (
                  <button key={m} className={`btn small ${settings.playMode === m ? 'primary' : 'ghost'}`}
                    onClick={() => update({ playMode: m })}>{label}</button>
                ))}
              </div>
            </Row>
            <Row label="结束后自动下一首" desc="关闭后播完当前曲即暂停">
              <Switch checked={settings.autoNextOnEnd !== false}
                onChange={(v) => update({ autoNextOnEnd: v })} />
            </Row>
            <Row label="搜索单击只加入队列" desc="开启后搜索页点单曲只追加到当前队列，不替换正在播放的列表">
              <Switch checked={Boolean(settings.searchSingleOnlyAdd)}
                onChange={(v) => update({ searchSingleOnlyAdd: v })} />
            </Row>
            <Row label="预加载下一首" desc="提前取下一首音源地址，网络差可关闭">
              <Switch checked={settings.preloadNext !== false}
                onChange={(v) => update({ preloadNext: v })} />
            </Row>
            <Row label="播放失败策略" desc="默认暂停并提示；开启后最多重试一次">
              <Switch checked={Boolean(settings.retryOnFailure)}
                onChange={(v) => update({ retryOnFailure: v })} onLabel="重试一次" offLabel="不重试" />
            </Row>
            <Row label="淡入淡出" desc="开头 / 结尾的音量渐变时长，0 为关闭">
              <div style={{ display: 'flex', gap: 6 }}>
                {[0, 200, 500].map((ms) => (
                  <button key={ms} className={`btn small ${(settings.fadeMs ?? 200) === ms ? 'primary' : 'ghost'}`}
                    onClick={() => update({ fadeMs: ms })}>{ms === 0 ? '关闭' : `${ms}ms`}</button>
                ))}
              </div>
            </Row>
            <div className="settings-note">
              每次播放都从头开始，不恢复上次歌曲 / 进度 / 歌单位置。
            </div>
          </div>
        </Section>
        )}

        {activeMenu === 'lyrics' && (
        <Section icon={<LyricsIcon size={17} color="var(--accent)" />} title="歌词">
          <div className="settings-group">
            <div className="settings-group-title">① 歌词从哪来</div>
            <Row label="主平台" desc="搜索歌词时优先查的平台">
              <div style={{ display: 'flex', gap: 6 }}>
                {(['qq', 'netease', 'kugou'] as const).map((p) => (
                  <button key={p} className={`btn small ${settings.lyricsSource === p ? 'primary' : 'ghost'}`}
                    onClick={() => update({ lyricsSource: p })}>{platformLabel[p]}</button>
                ))}
              </div>
            </Row>
            <Row label="平台顺序" desc="多平台都有结果时靠前优先，同名结果只保留靠前来源">
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                {(settings.lyricsSourcePriority ?? ['qq', 'netease', 'kugou']).map((p, i) => (
                  <span key={p} className="chip">
                    {i + 1}. {platformLabel[p]}
                    <button disabled={i === 0} onClick={() => movePlatform(i, -1)} title="上移">↑</button>
                    <button disabled={i === (settings.lyricsSourcePriority?.length ?? 3) - 1}
                      onClick={() => movePlatform(i, 1)} title="下移">↓</button>
                  </span>
                ))}
              </div>
            </Row>
            <div className="settings-note">
              实际生效顺序：手动歌词 → 曲库歌词（达到下方门槛）→ B 站字幕 → 低置信曲库歌词（开启兜底时）。
            </div>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">② 曲库歌词门槛</div>
            <Row label="启用门槛" desc="曲库歌词置信度 ≥ 此值才优先于 B 站字幕">
              <SliderField value={settings.lyricsConfidenceThreshold ?? DEFAULT_LYRICS_CONFIDENCE_THRESHOLD}
                onChange={(n) => update({ lyricsConfidenceThreshold: n })}
                min={0.5} max={1} step={0.05} format={(n) => n.toFixed(2)} />
            </Row>
            <Row label="低置信兜底" desc="开启：没有更高优先级歌词时才用低置信曲库歌词；关闭：完全忽略">
              <Switch checked={settings.lyricsLowConfidenceFallback !== false}
                onChange={(v) => update({ lyricsLowConfidenceFallback: v })} />
            </Row>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">③ 显示</div>
            <Row label="歌词显示" desc="关闭后歌词页不渲染歌词行；面板仍可用顶部按钮收起">
              <Switch checked={settings.showLyrics !== false}
                onChange={(v) => update({ showLyrics: v })} />
            </Row>
            <Row label="桌面悬浮歌词" desc="在桌面顶部显示逐字歌词">
              <button className={`btn small ${settings.showDesktopLyrics ? 'primary' : 'ghost'}`}
                onClick={() => {
                  const next = !settings.showDesktopLyrics
                  update({ showDesktopLyrics: next })
                  if (next) window.electronAPI.openLyricsWindow()
                  else window.electronAPI.closeLyricsWindow()
                }}>
                {settings.showDesktopLyrics ? <><Check size={14} /> 已开启</> : '开启'}
              </button>
            </Row>
            <Row label="字体大小" desc="歌词页正文字号">
              <SliderField value={settings.lyricsFontSize ?? DEFAULT_LYRICS_FONT_SIZE}
                onChange={(n) => update({ lyricsFontSize: n })}
                min={12} max={32} step={1} format={(n) => `${n}px`} />
            </Row>
            <Row label="滚动方式" desc="平滑跟随 / 瞬间定位 / 始终居中">
              <div style={{ display: 'flex', gap: 6 }}>
                {([['smooth', '平滑'], ['instant', '瞬间'], ['center', '居中']] as const).map(([m, label]) => (
                  <button key={m} className={`btn small ${(settings.lyricsScrollMode ?? 'smooth') === m ? 'primary' : 'ghost'}`}
                    onClick={() => update({ lyricsScrollMode: m })}>{label}</button>
                ))}
              </div>
            </Row>
            <Row label="翻译 / 罗马音" desc="有翻译时显示在歌词行下方">
              <Switch checked={settings.lyricsShowTranslation !== false}
                onChange={(v) => update({ lyricsShowTranslation: v })} />
            </Row>
          </div>
        </Section>
        )}

        {activeMenu === 'match' && (
        <Section icon={<Monitor size={17} color="var(--accent)" />} title="匹配">
          <div className="settings-group">
            <div className="settings-group-title">① 自动匹配</div>
            <Row label="开关" desc="新歌加入歌单时自动查曲库；关闭后只保留字幕和本地歌词">
              <Switch checked={settings.autoMatchEnabled !== false}
                onChange={(v) => update({ autoMatchEnabled: v })} />
            </Row>
            <div className="settings-note">
              匹配对象是 QQ 音乐 / 网易云 / 酷狗的搜索结果，不是本地曲库。
              得分 = MIN(标题清洗上限, 0.5×标题 + 0.3×歌手 + 0.1×时长 + 排名加分)；
              时长差超过 30 秒或白名单歌手冲突直接判 0。
            </div>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">② 结果采纳规则</div>
            <Row label="高置信 · 自动采纳" desc="得分 ≥ 此值直接写入匹配结果">
              <SliderField value={settings.matchAutoAdoptThreshold ?? DEFAULT_MATCH_AUTO_ADOPT_THRESHOLD}
                onChange={(n) => update({ matchAutoAdoptThreshold: n })}
                min={0.5} max={1} step={0.05} format={(n) => n.toFixed(2)} />
            </Row>
            <Row label="中置信 · 待确认" desc="介于两个阈值之间只存候选；低于此值直接丢弃">
              <SliderField value={settings.matchPendingThreshold ?? DEFAULT_MATCH_PENDING_THRESHOLD}
                onChange={(n) => update({ matchPendingThreshold: n })}
                min={0.3} max={1} step={0.05} format={(n) => n.toFixed(2)} />
            </Row>
            <Row label="歌手白名单" desc="宽松：包含即通过；严格：必须与名单完全一致">
              <div style={{ display: 'flex', gap: 6 }}>
                {([['loose', '宽松'], ['strict', '严格']] as const).map(([m, label]) => (
                  <button key={m} className={`btn small ${(settings.artistWhitelistMode ?? 'loose') === m ? 'primary' : 'ghost'}`}
                    onClick={() => update({ artistWhitelistMode: m })}>{label}</button>
                ))}
              </div>
            </Row>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">③ 清洗规则</div>
            <Row label="噪声词 / 优先提取规则 / 歌手白名单" desc="编辑匹配清洗规则，保存后立即生效">
              <button className="btn ghost small" onClick={() => setShowCleanRules(true)}>
                <SettingsIcon size={13} /> 编辑规则
              </button>
            </Row>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">④ 缓存与批量</div>
            <Row label="搜索结果缓存" desc={`0 = 不缓存 · 当前内存 ${matchCacheCount} 条`}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <NumberField value={settings.searchCacheHours ?? 24}
                  onChange={(n) => update({ searchCacheHours: n })}
                  min={0} max={168} step={1} suffix="小时" />
                <button className="btn ghost small" onClick={clearMatchCache}><Trash2 size={13} /> 清除</button>
              </div>
            </Row>
            <Row label="批量重新匹配" desc="未匹配歌曲 / 待确认候选重新查曲库，可随时取消">
              <div style={{ display: 'flex', gap: 6 }}>
                <button className="btn ghost small" disabled={batch?.status === 'running'}
                  onClick={() => startBatch('unmatched')}>未匹配歌曲</button>
                <button className="btn ghost small" disabled={batch?.status === 'running'}
                  onClick={() => startBatch('lowConfidence')}>待确认候选</button>
                {batch?.status === 'running' && (
                  <button className="btn ghost small" onClick={() => metaApi.cancelBatchRematch()}>取消</button>
                )}
              </div>
            </Row>
            {batch && (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
                {batch.status === 'running' ? '匹配中…' : batch.status === 'cancelled' ? '已取消' : '已完成'}：
                {batch.done}/{batch.total} · 更新 {batch.updated} · 失败 {batch.failed}
              </div>
            )}
          </div>
        </Section>
        )}

        {activeMenu === 'network' && (
        <Section icon={<Gauge size={17} color="var(--accent)" />} title="网络与快捷键">
          <div className="settings-group">
            <div className="settings-group-title">① 网络请求</div>
            <Row label="请求超时" desc="单次 B 站请求超时时间，默认 15 秒">
            <NumberField value={settings.requestTimeoutMs ?? 15000}
              onChange={(n) => update({ requestTimeoutMs: n })}
              min={3000} max={60000} step={1000} suffix="ms" />
          </Row>
          <Row label="重试次数" desc="网络 / 超时失败时的重试次数；B 站业务错误（412 / -352）不重试">
            <NumberField value={settings.requestRetries ?? 1}
              onChange={(n) => update({ requestRetries: n })}
              min={0} max={5} step={1} suffix="次" />
          </Row>
          <Row label="并发数" desc="同时进行的 B 站请求上限，默认 3">
            <NumberField value={settings.concurrency ?? 3}
              onChange={(n) => update({ concurrency: n })}
              min={1} max={16} step={1} suffix="个" />
          </Row>
          <Row label="代理" desc="默认跟随系统；手动模式填 host:port 或 scheme://host:port，B 站 API 与曲库搜索走该代理">
            <div style={{ display: 'flex', gap: 6 }}>
              {([['system', '跟随系统'], ['none', '直连'], ['manual', '手动']] as const).map(([m, label]) => (
                <button key={m} className={`btn small ${(settings.proxyMode ?? 'system') === m ? 'primary' : 'ghost'}`}
                  onClick={() => update({ proxyMode: m })}>{label}</button>
              ))}
            </div>
          </Row>
          {settings.proxyMode === 'manual' && (
            <Row label="代理地址" desc="失焦或回车后保存，立即生效，无需重启">
              <TextField value={settings.proxyUrl ?? ''} placeholder="127.0.0.1:7890"
                onChange={(s) => update({ proxyUrl: s.trim() })} />
            </Row>
          )}
          <Row label="CDN 节点测速" desc={cdnResults.length ? `最快节点：${cdnResults[0].node} (${cdnResults[0].latency}ms)` : '测试各 B 站 CDN 节点延迟'}>
            <button className="btn ghost small" onClick={testCdn} disabled={testing}>{testing ? '测速中…' : '开始测速'}</button>
          </Row>
            <div className="settings-note">
              手动代理作用于 B 站 API、曲库搜索与 CDN 测速；登录接口、音源与封面下载仍走直连。
            </div>
          </div>

          <div className="settings-group">
            <div className="settings-group-title">② 全局快捷键</div>
            <Row label="启用全局快捷键" desc="默认关闭，避免与系统或其他软件抢键；开启后保存即自动重新注册">
              <Switch checked={Boolean(settings.hotkeysEnabled)}
                onChange={(v) => update({ hotkeysEnabled: v })} />
            </Row>
            {([
              ['playPause', '播放 / 暂停'],
              ['next', '下一首'],
              ['prev', '上一首'],
              ['volumeUp', '音量 +'],
              ['volumeDown', '音量 -'],
            ] as [keyof NonNullable<AppHotkeys>, string][]).map(([key, label]) => (
              <Row key={key} label={label} desc="点击输入框后直接按组合键，如 Ctrl+Alt+P">
                <ShortcutCapture
                  value={settings.hotkeys?.[key] ?? ''}
                  disabled={settings.hotkeysEnabled === false}
                  onChange={(acc) => update({ hotkeys: { ...settings.hotkeys, [key]: acc } })}
                />
              </Row>
            ))}
            <div className="settings-note">
              支持 Ctrl / Alt / Shift / Win 叠加；组合被占用会提示。托盘菜单始终提供播放 / 暂停、上一首、下一首、显示 / 隐藏窗口与退出。
            </div>
          </div>
        </Section>
        )}

        {activeMenu === 'data' && (
        <Section icon={<Database size={17} color="var(--accent)" />} title="数据与备份">
          <div className="settings-group">
            <div className="settings-group-title">① 存储位置</div>
            <Row label="应用数据位置" desc={dirStatus?.dataDir || '读取中…'}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>bbsound.db / user-info.json / settings.json</span>
          </Row>
          <Row label="缓存位置" desc={dirStatus?.cacheDir || '读取中…'}>
            <button className="btn ghost big" onClick={async () => {
              const p = await windowApi.chooseCacheDir()
              if (p) { setDirStatus(await windowApi.getDirStatus()); setNeedRestart(true); showToast('已切换，重启后生效', 'success') }
            }}><FolderOpen size={14} /> 设置缓存位置</button>
          </Row>
          {needRestart && (
            <Row label="需要重启" desc="切换缓存目录后必须重启应用才能生效">
              <button className="btn primary small" onClick={() => windowApi.restartApp()}><RefreshCw size={14} /> 立即重启</button>
            </Row>
          )}
          </div>

          <div className="settings-group">
            <div className="settings-group-title">② 媒体缓存</div>
            <Row label="媒体缓存上限" desc="音源与封面共用此上限，超出后按最旧文件淘汰；0 = 不再缓存新文件（旧文件请点右侧清空）">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input type="range" min={0} max={5120} step={256}
                value={settings.cacheSizeMB ?? 0}
                onChange={(e) => update({ cacheSizeMB: Number((e.target as HTMLInputElement).value) })}
                style={{ width: 140 }} />
              <span style={{ fontSize: 13, minWidth: 52 }}>
                {((settings.cacheSizeMB ?? 0) / 1024).toFixed(2)} GB
              </span>
            </div>
          </Row>
          <Row label="已用媒体缓存" desc={cacheStats
            ? `已用 ${(cacheStats.totalBytes / 1024 / 1024 / 1024).toFixed(2)} GB · 音源 ${cacheStats.audioFiles} 个 / 封面 ${cacheStats.coverFiles} 个 · 上限 ${(cacheStats.limitBytes / 1024 / 1024 / 1024).toFixed(2)} GB`
            : '读取中…'}>
            <button className="btn ghost small" onClick={async () => {
              try {
                setCacheStats(await windowApi.clearMediaCache())
                showToast('媒体缓存已清空', 'success')
              } catch (error) { showToast(toFriendlyError(error), 'error') }
            }}><Trash2 size={13} /> 清空</button>
          </Row>

          </div>

          <div className="settings-group">
            <div className="settings-group-title">③ 备份与恢复</div>
          {/* 导出 */}
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12, marginTop: 8 }}>
            <div style={{ fontSize: 13, marginBottom: 8 }}>导出备份 · 选择要包含的项目</div>
            <BackupChecks sel={backupSel} setSel={setBackupSel} />
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 8 }}>
              用户信息（含 Cookie）默认不勾选；勾选后导出会二次确认，生成的 ZIP 含 B 站登录凭据，请勿外传或上传网盘。
            </div>
            <button className="btn ghost small" onClick={doExport} disabled={busy} style={{ marginTop: 10 }}>
              <Download size={14} /> 导出为 ZIP
            </button>
          </div>

          {/* 导入 */}
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12, marginTop: 14 }}>
            <div style={{ fontSize: 13, marginBottom: 8 }}>导入备份</div>
            <button className="btn ghost small" onClick={doPickImport} disabled={busy}><Upload size={14} /> 选择备份文件</button>
            {pendingImport && (
              <div style={{ marginTop: 12, padding: 12, border: '1px solid var(--border)', borderRadius: 8 }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8, wordBreak: 'break-all' }}>
                  文件：{pendingImport.filePath}<br />
                  导出时间：{new Date(pendingImport.manifest.exportedAt).toLocaleString()} · 版本：{pendingImport.manifest.appVersion}
                </div>
                <div style={{ fontSize: 13, marginBottom: 6 }}>选择要导入的项目</div>
                <BackupChecks sel={importSel} setSel={setImportSel} />
                <div style={{ fontSize: 13, margin: '10px 0 6px' }}>冲突策略</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {([['overwrite', '覆盖'], ['merge', '合并'], ['skip', '跳过重复']] as const).map(([v, label]) => (
                    <button key={v} className={`btn small ${importStrategy === v ? 'primary' : 'ghost'}`}
                      onClick={() => setImportStrategy(v)}>{label}</button>
                  ))}
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 8 }}>
                  合并只更新匹配字段，不覆盖原始标题/歌手/封面；导入前自动在 cache 生成回滚点。
                </div>
                {importSel.userInfo && (
                  <div style={{ fontSize: 11, color: 'var(--danger, #e5484d)', marginTop: 6 }}>
                    已勾选用户信息：导入会覆盖当前 B 站登录凭据，请确认备份来源可信。
                  </div>
                )}
                <button className="btn primary small" onClick={doImport} disabled={busy} style={{ marginTop: 10 }}>
                  <Upload size={14} /> 确认导入
                </button>
              </div>
            )}
          </div>
          </div>
        </Section>
        )}

        {activeMenu === 'account' && (
        <Section icon={<SettingsIcon size={17} color="var(--accent)" />} title="账号">
          <Row label={user?.isLogin ? `已登录：${user.name}` : '未登录'} desc="登录后可访问收藏夹、稍后再看等">
            <button className="btn ghost small" onClick={onLogout} disabled={!user?.isLogin}><Trash2 size={14} /> 退出登录</button>
          </Row>
        </Section>
        )}

      </div>

      <div className="settings-footer">BBSound · 喜欢的歌慢慢听，喜欢的事慢慢做 · 第三方开源项目，与哔哩哔哩无关 · MIT License</div>

      {/* 清洗规则弹窗：由匹配页入口触发，内容与原内嵌区块一致 */}
      {showCleanRules && (
        <div className="modal-overlay" onClick={() => setShowCleanRules(false)}>
          <div className="modal clean-rules-modal" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <h2 style={{ fontSize: 18 }}>清洗规则</h2>
              <button className="btn ghost small" onClick={() => setShowCleanRules(false)} title="关闭"><X size={16} /></button>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 12 }}>
              {dirStatus?.dataDir ? `${dirStatus.dataDir}\\match` : '读取中…'} · 保存后立即生效
            </div>
            <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
              {(['noise', 'priority', 'artists'] as const).map((tab) => (
                <button key={tab} className={`btn small ${matchTab === tab ? 'primary' : 'ghost'}`}
                  onClick={() => setMatchTab(tab)}>{tabLabel(tab)}</button>
              ))}
            </div>
            {!matchCfg && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>配置读取中…</div>}
            {matchCfg && matchTab === 'noise' && (
              <ChipsEditor items={matchCfg.noise.words}
                onChange={(words) => patchMatch({ noise: { ...matchCfg.noise, words } })}
                placeholder="输入噪声词，多个用 + 分隔" />
            )}
            {matchCfg && matchTab === 'artists' && (
              <ChipsEditor items={matchCfg.artists.artists}
                onChange={(artists) => patchMatch({ artists: { ...matchCfg.artists, artists } })}
                placeholder="输入歌手名，多个用 + 分隔" />
            )}
            {matchCfg && matchTab === 'priority' && (
              <div>
                {matchCfg.priority.rules.map((rule, i) => (
                  <div key={rule.id} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, marginBottom: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <strong style={{ fontSize: 13 }}>{rule.id}</strong>
                      <button className="btn ghost small"
                        onClick={() => patchMatch({ priority: { ...matchCfg.priority, rules: matchCfg.priority.rules.filter((_, j) => j !== i) } })}>
                        <X size={13} /> 删除
                      </button>
                    </div>
                    <input value={rule.pattern} placeholder="正则"
                      onChange={(e) => {
                        const rules = [...matchCfg.priority.rules]
                        rules[i] = { ...rule, pattern: e.target.value }
                        patchMatch({ priority: { ...matchCfg.priority, rules } })
                      }} />
                    <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                      <select value={rule.action}
                        onChange={(e) => {
                          const rules = [...matchCfg.priority.rules]
                          rules[i] = { ...rule, action: e.target.value as MatchPriorityRule['action'] }
                          patchMatch({ priority: { ...matchCfg.priority, rules } })
                        }}>
                        <option value="extract_title">提取歌名</option>
                        <option value="split_title_artist">拆分歌名/歌手</option>
                        <option value="remove">移除</option>
                      </select>
                      <select value={rule.confidence}
                        onChange={(e) => {
                          const rules = [...matchCfg.priority.rules]
                          rules[i] = { ...rule, confidence: e.target.value as MatchPriorityRule['confidence'] }
                          patchMatch({ priority: { ...matchCfg.priority, rules } })
                        }}>
                        <option value="high">高</option>
                        <option value="medium">中</option>
                        <option value="low">低</option>
                      </select>
                    </div>
                  </div>
                ))}
                <button className="btn ghost small" onClick={() => {
                  const rules = [...matchCfg.priority.rules, {
                    id: `rule_${Date.now()}`, pattern: '', action: 'remove' as const,
                    confidence: 'low' as const, description: '',
                  }]
                  patchMatch({ priority: { ...matchCfg.priority, rules } })
                }}><Plus size={13} /> 添加规则</button>
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
              <button className="btn primary small" onClick={saveMatch} disabled={!matchDirty || busy}>
                <Check size={13} /> 保存
              </button>
              <button className="btn ghost small" onClick={resetMatch}><RotateCcw size={13} /> 恢复默认</button>
              <button className="btn ghost small" onClick={reloadMatch}><RefreshCw size={13} /> 重新加载</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** 清洗规则标签页的内部键 → 中文标题 */
function tabLabel(tab: 'noise' | 'priority' | 'artists'): string {
  return tab === 'noise' ? '噪声词' : tab === 'priority' ? '优先提取规则' : '歌手白名单'
}

/** 备份项：按「业务数据 / 配置 / 敏感数据」分组，标签用人话说；歌词整表一类，不拆单独字幕项 */
function BackupChecks({ sel, setSel }: {
  sel: BackupSelection
  setSel: (s: BackupSelection) => void
}) {
  const dataItems: { key: keyof BackupSelection; label: string }[] = [
    { key: 'playlists', label: '歌单与曲目列表' },
    { key: 'music', label: '匹配信息（歌名 / 歌手 / 封面 / 来源）' },
    { key: 'lyrics', label: '歌词（曲库 / 手动 / 导入 / B 站字幕）' },
  ]
  const configItems: { key: keyof BackupSelection; label: string }[] = [
    { key: 'matchRules', label: '匹配清洗规则' },
  ]
  const sensitiveItems: { key: keyof BackupSelection; label: string }[] = [
    { key: 'userInfo', label: '用户信息（含 Cookie）' },
  ]
  const renderItem = ({ key, label }: { key: keyof BackupSelection; label: string }) => (
    <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
      <input type="checkbox" checked={Boolean(sel[key])}
        onChange={(e) => setSel({ ...sel, [key]: e.target.checked })} />
      {label}
      {key === 'userInfo' && sel.userInfo && (
        <span style={{ color: 'var(--danger, #e5484d)', fontSize: 11 }}>含敏感凭据</span>
      )}
    </label>
  )
  return (
    <div>
      <div className="settings-group-title">业务数据</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px', marginBottom: 10 }}>
        {dataItems.map(renderItem)}
      </div>
      <div className="settings-group-title">配置</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px', marginBottom: 10 }}>
        {configItems.map(renderItem)}
      </div>
      <button className="btn ghost small" style={{ marginBottom: 12 }}
        onClick={() => setSel({
          playlists: true, music: true, lyrics: true,
          matchRules: true, userInfo: false,
        })}>全选（不含登录）</button>
      <div className="settings-group-title">敏感数据</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px' }}>
        {sensitiveItems.map(renderItem)}
      </div>
    </div>
  )
}
