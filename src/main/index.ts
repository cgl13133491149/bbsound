/**
 * 主进程入口
 * 职责：创建窗口、注册 IPC、注入音频流请求头、优雅停机、单实例锁
 *
 * @file index.ts
 * @description Electron 主进程入口，负责窗口与托盘创建、单实例锁、IPC 注册、请求头注入与优雅停机
 * @dependencies electron、node:path、@electron-toolkit/utils、./ipc、./system/logger、./utils/config、./utils/cacheDir、./system/hotkeys、./system/mediaCache、./data/settingsFile、./data/services/queueService、./system/proxy
 * @usedBy Electron 应用启动时由 package.json 的 main 入口加载
 * @note 未取得单实例锁时本进程直接退出，只有持锁实例创建窗口/注册 IPC；关闭窗口仅隐藏，托盘常驻，只有托盘菜单「退出」才真正退出
 */
import { join } from 'node:path'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import { BrowserWindow, Menu, Tray, app, session, shell } from 'electron'
import { registerIpcHandlers } from './ipc'
import { logger } from './system/logger'
import { config } from './utils/config'
import { applyCacheUserDataPath } from './utils/cacheDir'
import { registerHotkeys, unregisterAllHotkeys } from './system/hotkeys'
import { startMediaCacheServer } from './system/mediaCache'
import { settingsFileStore } from './data/settingsFile'
import { queueService } from './data/services/queueService'
import { songService } from './data/services/songService'
import { applyProxySettings } from './system/proxy'

// Chromium 的 Cache / Code Cache / Local Storage 等全部落到 exe 同目录的 cache/，
// 与 data/ 里的应用数据分开；必须在 ready 之前
applyCacheUserDataPath()

let mainWindow: BrowserWindow | null = null
let lyricsWindow: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false

/** 窗口图标路径（开发态在源码 build/，打包后在 asar 内） */
const windowIcon = join(__dirname, '../../build/icon.png')

/** 从托盘 / 第二实例恢复主窗口 */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow()
    return
  }
  mainWindow.show()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
}

/** 托盘菜单复用全局快捷键的动作通道，渲染层负责真正控制播放器 */
function sendTrayAction(action: 'playPause' | 'next' | 'prev'): void {
  mainWindow?.webContents.send('hotkey:action', action)
}

/** 创建系统托盘：菜单提供显示窗口 / 退出，关闭窗口只隐藏不退出 */
function createTray(): void {
  if (tray && !tray.isDestroyed()) return
  tray = new Tray(windowIcon)
  tray.setToolTip('BBSound - 喜欢的歌慢慢听')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '播放 / 暂停', click: () => sendTrayAction('playPause') },
    { label: '上一首', click: () => sendTrayAction('prev') },
    { label: '下一首', click: () => sendTrayAction('next') },
    { type: 'separator' },
    { label: '显示 / 隐藏主窗口', click: () => {
      if (mainWindow?.isVisible()) mainWindow.hide()
      else showMainWindow()
    } },
    { label: '退出', click: () => { quitting = true; app.quit() } },
  ]))
  tray.on('click', () => {
    if (mainWindow?.isVisible()) mainWindow.hide()
    else showMainWindow()
  })
}

/** 创建主窗口：加载渲染页、注入启动参数，并绑定 close 事件为隐藏到托盘 */
function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0f0f12',
    titleBarStyle: 'hidden',
    icon: windowIcon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  })

  // 启动行为：默认正常显示；开启「启动最小化到托盘」时直接隐藏，继续后台播放
  window.on('ready-to-show', () => {
    const hideOnStartup = () => settingsFileStore.getSettings().startupMinimizeToTray === true
    if (!hideOnStartup()) {
      window.show()
      return
    }
    window.hide()
    // 某些平台在启动阶段会再触发 activate 把窗口显示出来，延迟复查一次
    setTimeout(() => {
      if (!window.isDestroyed() && hideOnStartup()) window.hide()
    }, 1200)
  })
  // 托盘常驻：只要没从托盘菜单「退出」，应用就一直在。
  // 最小化 = 正常最小化，任务栏图标与托盘图标都在，后台继续播放；
  // 点 X = 只隐藏主窗口，任务栏图标消失、托盘保留。
  window.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    window.hide()
  })
  window.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url).catch((error) =>
      logger.error('打开外部链接失败', { error }))
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void window.loadURL(process.env['ELECTRON_RENDERER_URL']).catch((error) =>
      logger.error('加载渲染页失败', { error }))
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html')).catch((error) =>
      logger.error('加载渲染页失败', { error }))
  }
  return window
}

/** 创建桌面悬浮歌词窗口（置顶、无边框、透明） */
function createLyricsWindow(): BrowserWindow {
  if (lyricsWindow && !lyricsWindow.isDestroyed()) {
    lyricsWindow.show()
    return lyricsWindow
  }
  const window = new BrowserWindow({
    // 单行歌词：默认只占一行的高度，用户可拖动边缘调高
    width: 900,
    height: 76,
    minWidth: 400,
    minHeight: 56,
    maxHeight: 180,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: true,
    skipTaskbar: true,
    hasShadow: false,
    icon: windowIcon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
    },
  })
  const url = is.dev && process.env['ELECTRON_RENDERER_URL']
    ? `${process.env['ELECTRON_RENDERER_URL']}/lyrics.html`
    : join(__dirname, '../renderer/lyrics.html')
  if (is.dev && url.startsWith('http')) {
    void window.loadURL(url).catch((error) => logger.error('加载歌词页失败', { error }))
  } else {
    void window.loadFile(url).catch((error) => logger.error('加载歌词页失败', { error }))
  }
  window.setIgnoreMouseEvents(false)
  return window
}

/** 注入 B 站 CDN 与 API 请求头（音频流需要 Referer） */
function setupRequestHeaders(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: [
        'https://*.bilivideo.com/*', 'http://*.bilivideo.com/*',
        'https://*.bilivideo.cn/*', 'http://*.bilivideo.cn/*',
        'https://*.mcdn.bilivideo.com/*', 'https://*.mcdn.bilivideo.cn/*',
        'https://*.bilibili.com/*', 'https://*.biliapi.net/*',
        'https://*.hdslb.com/*', 'http://*.hdslb.com/*',
        'https://*.biliimg.com/*', 'http://*.biliimg.com/*',
        'https://y.qq.com/*', 'https://*.y.qq.com/*',
      ],
    },
    (details, callback) => {
      details.requestHeaders['Referer'] = 'https://www.bilibili.com/'
      details.requestHeaders['Origin'] = 'https://www.bilibili.com'
      if (!details.requestHeaders['User-Agent']) {
        details.requestHeaders['User-Agent'] = config.userAgent
      }
      callback({ requestHeaders: details.requestHeaders })
    },
  )
  // 注：不再对所有 https 响应全局注入 Access-Control-Allow-Origin。
  // 这会让极验脚本（自带 ACAO:*）出现重复头导致 CORS 校验失败、滑块不显示。
  // B 站歌词/字幕等跨域请求由主进程代理（IPC），渲染进程不直接请求，无需此处放行。
}

/** 单实例锁：阻止重复启动 */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  // 已有实例在跑：本进程必须退出。两个进程会各自建一个 Audio，表现就是「新歌响了、旧歌没停」
  console.warn('[BBSound] 已有实例正在运行，当前实例退出')
  app.quit()
} else {
  app.on('second-instance', () => showMainWindow())
}

// 只有拿到锁的实例才创建窗口 / 注册 IPC，避免重复进程各自播放
if (gotLock) app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.bbsound.desktop')
  // 启动时载入上次退出的队列快照；渲染层 hydrate 时会经 IPC 取回并恢复列表
  queueService.restore()
  setupRequestHeaders()
  applyProxySettings()
  startMediaCacheServer()
  createTray()
  // 快捷键默认关闭，避免与系统或其他软件抢键
  const bootSettings = settingsFileStore.getSettings()
  registerHotkeys(bootSettings.hotkeysEnabled === false ? {} : bootSettings.hotkeys)

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  registerIpcHandlers({
    getMainWindow: () => mainWindow,
    openLyricsWindow: () => {
      lyricsWindow = createLyricsWindow()
    },
    closeLyricsWindow: () => {
      lyricsWindow?.close()
      lyricsWindow = null
    },
    updateLyrics: (payload) => {
      if (lyricsWindow && !lyricsWindow.isDestroyed()) {
        lyricsWindow.webContents.send('lyrics:data', payload)
      }
    },
    getVersion: () => app.getVersion(),
  })

  mainWindow = createMainWindow()

  // 老数据回源核对：只修正未匹配且 bl_title 误写成视频总标题的分 P 行，失败不影响启动
  void songService.repairRawTitles().then((fixed) => {
    if (fixed) logger.info('已回源修正误写为视频总标题的分 P', { fixed })
  }).catch((error) => logger.warn('分 P 原始标题回源核对跳过', { error }))

  app.on('activate', () => showMainWindow())
})

/** 窗口全部关闭也不退出：托盘常驻，只有托盘菜单「退出」会调用 app.quit() */
app.on('window-all-closed', () => {
  // 故意不调用 app.quit()
})

app.on('before-quit', () => {
  quitting = true
  // 队列常驻内存，只有真正退出时才由 QueueService 写入 queue.json
  queueService.flush()
  unregisterAllHotkeys()
  logger.info('app quitting')
})

// 全局兜底异常处理
process.on('uncaughtException', (error) => {
  logger.error('uncaught exception', { message: error.message })
})
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled rejection', { reason: String(reason) })
})
