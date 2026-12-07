/**
 * 备份导出 / 导入（需求 11）
 * - 导出：按勾选项查 SQLite + 读 match JSON，写 ZIP + manifest
 * - 导入：校验 manifest → 选项确认 → 自动回滚快照 → 事务写入 → 统计
 * - 默认不含 user-info.json；勾选 Cookie 需 UI 二次确认
 *
 * @file backup.ts
 * @description 实现应用备份的导出、预览校验与导入，包含自动回滚快照与冲突策略处理
 * @dependencies electron（app / dialog / BrowserWindow）、node:crypto、node:fs、node:path、../../bridge/types、../utils/cacheDir、./store、./matchConfig、./zip
 * @usedBy ipc.ts（BACKUP_* 与 backup:prepareImport 等通道）
 * @note 默认不导出 user-info.json（敏感信息需 UI 二次确认）；导入前自动写 cache/backup-before-import-*.zip 回滚点，失败整体回滚；schema_version 必须与当前版本一致；
 *       备份项按业务数据 / 配置 / 敏感数据归类，歌词整表一类（bl_* 字幕 + source_* 平台歌词同行），不拆单独字幕表，避免导入过滤失效
 */
import { app, dialog, BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  BackupManifest, BackupSelection, ImportReport, ImportStrategy,
} from '../../bridge/types'
import { getCacheDir } from '../utils/cacheDir'
import { localStore } from './store'
import { getMatchRuleText, writeMatchRuleText } from './matchConfig'
import { createZip, readZip } from './zip'

const SCHEMA_VERSION = 2
const MANIFEST = 'backup/manifest.json'

/** 默认备份勾选项：业务数据与配置全选、敏感的用户信息不选 */
function defaultSelection(): BackupSelection {
  return {
    playlists: true, music: true, lyrics: true,
    matchRules: true, userInfo: false,
  }
}

/** 计算文本 SHA-1，用于校验备份内容完整性 / 生成文件名 */
function sha1(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 40)
}

/** 导出：弹保存对话框，返回文件路径（取消返回 null） */
export async function exportBackup(selection: BackupSelection): Promise<string | null> {
  const sel = { ...defaultSelection(), ...selection }
  const win = BrowserWindow.getFocusedWindow()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const r = await dialog.showSaveDialog(win!, {
    title: '导出 BBSound 备份',
    defaultPath: join(app.getPath('documents'), `bbsound-backup-${stamp}.zip`),
    filters: [{ name: 'BBSound 备份', extensions: ['zip'] }],
  })
  if (r.canceled || !r.filePath) return null

  const files: Record<string, string> = {}
  const counts: Record<string, number> = {}
  const items: string[] = []
  const hashes: Record<string, string> = {}

  const put = (path: string, data: unknown) => {
    const text = JSON.stringify(data, null, 2)
    files[path] = text
    hashes[path] = sha1(text)
  }

  if (sel.playlists) {
    const rows = localStore.exportPlaylistRows()
    put('backup/playlists.json', rows)
    counts.playlists = rows.reduce((n, p) => n + p.items.length, 0)
    items.push('playlists')
  }
  if (sel.music) {
    const rows = localStore.exportMusicRows()
    put('backup/music.json', rows)
    counts.music = rows.length
    items.push('music')
  }
  if (sel.lyrics) {
    // 歌词整表备份：B站字幕(bl_*) 与平台歌词(source_*) 同处一行，不拆单独字幕项
    const rows = localStore.exportLyricRows()
    put('backup/lyrics.json', rows)
    counts.lyrics = rows.length
    items.push('lyrics')
  }
  if (sel.matchRules) {
    const text = getMatchRuleText()
    files['backup/match_rule.json'] = text
    hashes['backup/match_rule.json'] = sha1(text)
    counts.matchRules = 1
    items.push('matchRules')
  }
  if (sel.userInfo) {
    // 敏感：只导出 cookie 与用户信息原文（明文警告由 UI 二次确认承担）
    const ui = localStore.get('userInfo')
    const cookie = localStore.getCookie()
    put('backup/user-info.json', { schema_version: SCHEMA_VERSION, userInfo: ui, bilibiliCookie: cookie })
    counts.userInfo = 1
    items.push('userInfo')
  }

  const manifest: BackupManifest = {
    schema_version: SCHEMA_VERSION,
    exportedAt: Date.now(),
    appVersion: app.getVersion(),
    appName: 'BBSound',
    items,
    counts,
    hashes,
  }
  put(MANIFEST, manifest)

  writeFileSync(r.filePath, createZip(files))
  return r.filePath
}

/** 读取备份清单（导入前预览与校验） */
export function inspectBackup(filePath: string): BackupManifest & { items: string[] } {
  let files: Record<string, string>
  try {
    files = readZip(readFileSync(filePath))
  } catch {
    throw new Error('备份文件不是有效的 ZIP')
  }
  const raw = files[MANIFEST]
  if (!raw) throw new Error('备份文件缺少 manifest.json，无法识别')
  let manifest: BackupManifest
  try {
    manifest = JSON.parse(raw) as BackupManifest
  } catch {
    throw new Error('备份 manifest 解析失败')
  }
  if (manifest.appName !== 'BBSound') throw new Error('这不是 BBSound 的备份文件')
  // 不做旧格式兼容：版本必须与当前程序完全一致，否则拒绝导入，避免缺字段的残缺数据入库
  if (manifest.schema_version !== SCHEMA_VERSION) {
    throw new Error(
      `备份版本(${manifest.schema_version})与当前程序(${SCHEMA_VERSION})不一致，不兼容旧备份，请用当前版本重新导出后再导入`,
    )
  }
  return manifest
}

/** 导入：弹打开对话框 → 校验 → 读文件，返回解析后的数据供 UI 确认选项 */
export async function prepareImport(): Promise<{
  filePath: string
  manifest: BackupManifest
  files: Record<string, string>
} | null> {
  const win = BrowserWindow.getFocusedWindow()
  const r = await dialog.showOpenDialog(win!, {
    title: '导入 BBSound 备份',
    properties: ['openFile'],
    filters: [{ name: 'BBSound 备份', extensions: ['zip'] }],
  })
  if (r.canceled || !r.filePaths[0]) return null
  const filePath = r.filePaths[0]
  const files = readZip(readFileSync(filePath))
  const manifest = inspectBackup(filePath)
  return { filePath, manifest, files }
}

/**
 * 执行导入。files 来自 prepareImport；selection 决定导入哪些项；strategy 决定冲突处理。
 * 导入前把当前数据导出到 cache/backup-before-import-时间戳.zip 作为回滚点。
 */
export function applyImport(
  files: Record<string, string>,
  selection: BackupSelection,
  strategy: ImportStrategy,
  manifest: BackupManifest,
): ImportReport {
  const report: ImportReport = { imported: {}, skipped: {}, failed: {} }
  const sel = { ...defaultSelection(), ...selection }

  // 1) 导入前自动快照回滚点
  let rollbackPath: string | undefined
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    rollbackPath = join(getCacheDir(), `backup-before-import-${stamp}.zip`)
    writeFileSync(rollbackPath, createZip({
      'backup/manifest.json': JSON.stringify({ ...manifest, exportedAt: Date.now() }, null, 2),
      'backup/playlists.json': JSON.stringify(localStore.exportPlaylistRows(), null, 2),
      'backup/music.json': JSON.stringify(localStore.exportMusicRows(), null, 2),
      'backup/lyrics.json': JSON.stringify(localStore.exportLyricRows(), null, 2),
    }))
  } catch {
    rollbackPath = undefined
  }
  report.rollbackPath = rollbackPath

  const parse = <T>(path: string, fallback: T): T => {
    try { return JSON.parse(files[path] ?? '') as T } catch { return fallback }
  }

  try {
    // 2) 数据库：歌单 / music / 歌词
    const data: Parameters<typeof localStore.importRows>[0] = { strategy }
    if (sel.playlists && files['backup/playlists.json']) data.playlists = parse('backup/playlists.json', [])
    if (sel.music && files['backup/music.json']) data.music = parse('backup/music.json', [])
    if (sel.lyrics && files['backup/lyrics.json']) {
      // 歌词整行导入：不再按不存在的 source 字段过滤字幕（该字段在 lyrics 表里不存在，
      // 旧判断永远为真且会遗漏同一行的字幕槽位），整行 bl_* + source_* 一起还原
      const rows = parse<any[]>('backup/lyrics.json', [])
      data.lyrics = rows
    }
    if (data.playlists || data.music || data.lyrics) {
      const result = localStore.importRows(data)
      Object.assign(report.imported, result.imported)
      Object.assign(report.skipped, result.skipped)
    }

    // 3) 匹配规则 JSON（单文件 match_rule.json）
    if (sel.matchRules) {
      const text = files['backup/match_rule.json']
      if (text) {
        try {
          writeMatchRuleText(text)
          report.imported.matchRules = 1
        } catch {
          report.failed['match_rule.json'] = 1
        }
      }
    }

    // 4) 用户信息（敏感，默认不选）
    if (sel.userInfo && files['backup/user-info.json']) {
      const ui = parse<{ userInfo?: any; bilibiliCookie?: Record<string, string> }>('backup/user-info.json', {})
      if (ui.userInfo) localStore.set('userInfo', ui.userInfo)
      if (ui.bilibiliCookie) localStore.setCookie(ui.bilibiliCookie)
      report.imported.userInfo = 1
    }
  } catch (error) {
    // 失败整体回滚
    if (rollbackPath && existsSync(rollbackPath)) {
      try {
        const snapFiles = readZip(readFileSync(rollbackPath))
        const snap = {
          playlists: parseFrom(snapFiles, 'backup/playlists.json', []),
          music: parseFrom(snapFiles, 'backup/music.json', []),
          lyrics: parseFrom(snapFiles, 'backup/lyrics.json', []),
        }
        localStore.restoreSnapshot(snap as any)
      } catch { /* 回滚也失败时保留回滚文件供手动恢复 */ }
    }
    throw error
  }
  return report
}

/** 从解压后的文件字典里取指定路径并 JSON 解析，缺失或损坏时返回 fallback */
function parseFrom(files: Record<string, string>, path: string, fallback: any): any {
  try { return JSON.parse(files[path] ?? '') } catch { return fallback }
}

export { defaultSelection }
