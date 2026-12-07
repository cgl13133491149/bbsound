/**
 * 目录管理（BBSound）
 * 开发与打包共用同一套路径工具函数：
 * - 打包态：以 exe 所在目录为基准
 * - 开发态：以项目根目录（app.getAppPath()）为基准，目录结构保持一致
 *
 * data/  应用数据：bbsound.db / user-info.json / settings.json / match/
 * cache/ 纯缓存：Chromium Cache / Code Cache / Local Storage / 图片 / 临时下载
 *
 * 写入失败（例如装在 Program Files 无写权限）时自动降级到系统 userData，
 * 并通过 getDirStatus() 把状态和提示交给 UI 显示。
 *
 * @file cacheDir.ts
 * @description 统一管理 data/ 与 cache/ 目录路径、可写性探测、失败降级及缓存目录自定义
 * @dependencies electron（app / dialog / BrowserWindow）、node:fs、node:path
 * @usedBy index.ts、ipc.ts、mediaCache.ts、data/db.ts、data/settingsFile.ts、data/userInfo.ts、data/matchConfig.ts、data/backup.ts、bilibili/lyrics.ts
 * @note applyCacheUserDataPath() 必须在 app.whenReady() 前调用；程序目录不可写时自动降级到系统 userData 并由 getDirStatus 提示 UI
 */
import { app, dialog, BrowserWindow } from 'electron'
import {
  accessSync, constants, mkdirSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 应用数据目录名（相对程序根目录） */
const DATA_FOLDER = 'data'
/** 纯缓存目录名（相对程序根目录），可自定义位置 */
const CACHE_FOLDER = 'cache'
/** 记录用户自定义缓存目录的指针文件名 */
const POINTER_FILE = 'cache-dir-pointer.json'

/** 目录状态：实际 data/cache 路径、是否发生降级、错误提示，供 UI 显示 */
export interface DirStatus {
  dataDir: string
  cacheDir: string
  /** 程序同级目录是否可写 */
  writable: boolean
  /** 是否已降级到系统 userData */
  fallback: boolean
  /** 降级 / 创建失败提示，UI 直接展示 */
  error?: string
}

let status: DirStatus | null = null

/** 基准目录：打包=exe 所在目录；开发=项目根目录 */
export function appRoot(): string {
  return app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath()
}

/** mkdir 成功不代表可写，写一个探针文件确认真实权限 */
function canWrite(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, '.bbsound-write-test')
    writeFileSync(probe, 'ok')
    unlinkSync(probe)
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 计算最终 data/cache 路径：优先程序目录，探测不可写时降级到系统 userData 并带上提示；
 * 结果缓存在模块内，进程生命周期内只算一次。
 */
function resolveDirs(): DirStatus {
  if (status) return status
  const base = appRoot()
  const dataDir = join(base, DATA_FOLDER)
  const defaultCache = join(base, CACHE_FOLDER)
  const dataOk = canWrite(dataDir)
  const cacheOk = canWrite(defaultCache)

  let finalData = dataDir
  let finalCache = defaultCache
  let fallback = false
  let error: string | undefined

  if (!dataOk || !cacheOk) {
    fallback = true
    error = '无法在程序目录创建 data / cache（可能没有写权限），已临时改用系统用户目录；建议把程序移到可写目录后重启。'
    const fb = app.getPath('userData')
    if (!dataOk) {
      finalData = join(fb, DATA_FOLDER)
      canWrite(finalData)
    }
    if (!cacheOk) {
      finalCache = join(fb, CACHE_FOLDER)
      canWrite(finalCache)
    }
  }

  // 可选：设置页自定义缓存位置（写指针在 data 目录，data 不可写时忽略）
  if (dataOk) {
    try {
      const f = join(finalData, POINTER_FILE)
      const p = JSON.parse(readFileSync(f, 'utf8')) as { cacheDir?: string }
      if (p.cacheDir && canWrite(p.cacheDir)) finalCache = p.cacheDir
    } catch { /* 无引导文件，用默认 */ }
  }

  status = {
    dataDir: finalData,
    cacheDir: finalCache,
    writable: dataOk && cacheOk,
    fallback,
    error,
  }
  return status
}

/** 应用数据目录（bbsound.db / user-info.json / settings.json / match/） */
export function getAppDataDir(): string {
  return resolveDirs().dataDir
}
/** 缓存目录（Chromium 缓存 / 图片 / 临时下载） */
export function getCacheDir(): string {
  return resolveDirs().cacheDir
}
/** UI 展示目录状态与降级提示 */
export function getDirStatus(): DirStatus {
  return { ...resolveDirs() }
}
/** 启动时确保两个目录都存在 */
export function ensureAppDirs(): void {
  resolveDirs()
}

/**
 * 把 Chromium 的 userData 指到缓存目录，让 Cache / Code Cache / Local Storage 等
 * 全部落在 exe 同级的 cache/ 里。必须在 app.whenReady() 之前调用。
 */
export function applyCacheUserDataPath(): void {
  try {
    const dir = getCacheDir()
    canWrite(dir)
    app.setPath('userData', dir)
  } catch {
    // 极端情况保持 Electron 默认 userData
  }
}

/** 设置页改缓存位置：只选父目录，程序强制建 cache 子目录 */
export function setCacheDir(parentDir: string): string {
  const target = join(resolve(parentDir), CACHE_FOLDER)
  canWrite(target)
  writeFileSync(join(getAppDataDir(), POINTER_FILE), JSON.stringify({ cacheDir: target }))
  if (status) status.cacheDir = target
  return target
}

/** 弹出目录选择框让用户指定缓存位置，写入指针文件；取消返回 null */
export async function chooseCacheDir(): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow()
  const r = await dialog.showOpenDialog(win!, {
    title: '选择缓存位置（程序会在其中创建 cache 文件夹）',
    properties: ['openDirectory', 'createDirectory'],
  })
  if (r.canceled || !r.filePaths[0]) return null
  return setCacheDir(r.filePaths[0])
}

/** 重启应用（缓存目录变更后生效），退出当前实例再拉起新进程 */
export function restartApp(): void {
  app.relaunch()
  app.exit(0)
}
