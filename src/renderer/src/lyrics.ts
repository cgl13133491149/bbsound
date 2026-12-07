/**
 * @file lyrics.ts
 * @description 桌面悬浮歌词窗口脚本：接收主窗口推送的歌词与进度，只显示当前一行（逐字高亮），不展示封面 / 歌名 / 歌手等其他信息。
 * @dependencies ../../bridge/types（LyricData / LyricLine）, window.electronAPI（onLyricsData / closeLyricsWindow）
 * @usedBy src/renderer/lyrics.html（<script type="module" src="/src/lyrics.ts">）；数据由 useAudio.ts 的 pushDesktopLyrics 经 IPC 推送
 * @note 字号、高亮色与锁定状态持久化在 localStorage；逐字高亮基于 LyricLine.words 的时间戳。
 */
import type { LyricData, LyricLine } from '../../bridge/types'

/** 根元素，用于写 CSS 变量（字号 / 高亮色） */
const root = document.documentElement
/** 歌词文本容器，逐行 renderCurrentLine 的结果注入这里 */
const lyricsBox = document.getElementById('lyrics')!

/** 高亮色循环 */
const COLORS = ['#ff7fa8', '#7ce7ff', '#ffd76e', '#a6ff9e', '#c9a6ff']
let colorIndex = Number(localStorage.getItem('lyricColorIndex') ?? 0)
/** 字号 */
let fontSize = Number(localStorage.getItem('lyricFontSize') ?? 30)
/** 是否锁定（禁止拖动） */
let locked = localStorage.getItem('lyricLocked') === '1'

/** 把字号 / 高亮色 / 锁定态从内存变量应用到 DOM（CSS 变量 + body 类 + 锁按钮图标） */
function applyPreferences() {
  root.style.setProperty('--lyric-size', `${fontSize}px`)
  root.style.setProperty('--sung-color', COLORS[colorIndex % COLORS.length])
  document.body.classList.toggle('locked', locked)
  const lockBtn = document.getElementById('lock')
  if (lockBtn) lockBtn.textContent = locked ? '🔒' : '🔓'
}

applyPreferences()

/** HTML 转义 */
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  )
}

/** 渲染当前行（有逐字时间戳时做卡拉OK高亮） */
function renderCurrentLine(line: LyricLine, t: number): string {
  const words = line.words
  if (!words?.length) return `<div class="line">${esc(line.text)}</div>`
  const html = words
    .map((word, i) => {
      const sung = word.time <= t
      const isActive = sung && (i + 1 >= words.length || words[i + 1].time > t)
      return `<span class="word ${sung ? 'sung' : ''} ${isActive ? 'active' : ''}">${esc(word.text)}</span>`
    })
    .join('')
  return `<div class="line">${html}</div>`
}

/** 主窗口经 IPC 推来的歌词数据：歌词正文 / 当前时间 / 时间轴偏移 / 路径参数 */
interface LyricsPayload {
  lyrics: LyricData | null
  currentTime: number
  offset: number
  /** 以下字段由主窗口推送，但单行模式不使用 */
  title?: string
  artist?: string
  cover?: string
}

window.electronAPI.onLyricsData((raw: unknown) => {
  const { lyrics, currentTime, offset } = raw as LyricsPayload
  if (!lyrics || !lyrics.lines.length) {
    lyricsBox.innerHTML = '<div class="empty">♪ 暂无歌词 ♪</div>'
    return
  }

  const t = currentTime + offset
  const lines = lyrics.lines
  let idx = lines.findIndex(
    (line, i) => t >= line.time && (i + 1 < lines.length ? t < lines[i + 1].time : true),
  )
  if (idx < 0) idx = 0
  lyricsBox.innerHTML = renderCurrentLine(lines[idx], t)
})

// ===== 控制条交互 =====
document.getElementById('fontMinus')?.addEventListener('click', () => {
  fontSize = Math.max(18, fontSize - 2)
  localStorage.setItem('lyricFontSize', String(fontSize))
  applyPreferences()
})
document.getElementById('fontPlus')?.addEventListener('click', () => {
  fontSize = Math.min(64, fontSize + 2)
  localStorage.setItem('lyricFontSize', String(fontSize))
  applyPreferences()
})
document.getElementById('colorCycle')?.addEventListener('click', () => {
  colorIndex = (colorIndex + 1) % COLORS.length
  localStorage.setItem('lyricColorIndex', String(colorIndex))
  applyPreferences()
})
document.getElementById('lock')?.addEventListener('click', (e) => {
  locked = !locked
  localStorage.setItem('lyricLocked', locked ? '1' : '0')
  applyPreferences()
  ;(e.currentTarget as HTMLElement).title = locked ? '已锁定（点击解锁）' : '锁定位置（禁止拖动）'
})
document.getElementById('close')?.addEventListener('click', () => {
  window.electronAPI.closeLyricsWindow()
})
