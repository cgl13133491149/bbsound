/**
 * 全局播放快捷键。
 * 只在主进程注册 Electron globalShortcut；修饰键可叠加（Ctrl/Alt/Shift/Super）。
 * 触发后把动作发给主窗口，渲染层负责调用播放器，避免主进程直接操作 audio 元素。
 *
 * @file hotkeys.ts
 * @description 注册/注销 Electron 全局快捷键，触发时向所有存活窗口广播 hotkey:action 动作
 * @dependencies electron（BrowserWindow / globalShortcut）、../../bridge/types（AppHotkeys 类型）、./logger
 * @usedBy index.ts（启动时注册、退出时注销）、ipc.ts（设置保存与 HOTKEY_SET 时重注册）
 * @note 返回注册失败的 accelerator 列表；总开关 hotkeysEnabled=false 时调用方传空对象以跳过注册
 */
import { BrowserWindow, globalShortcut } from 'electron'
import type { AppHotkeys } from '../../bridge/types'
import { logger } from './logger'

/** 可注册的快捷键动作名（对应 AppHotkeys 的每个键） */
export type HotkeyAction = keyof NonNullable<AppHotkeys>

const registered = new Set<string>()

/** 重新注册全部快捷键；返回注册失败的 accelerator 列表 */
export function registerHotkeys(hotkeys?: AppHotkeys): string[] {
  for (const acc of registered) {
    try { globalShortcut.unregister(acc) } catch { /* 已失效 */ }
  }
  registered.clear()

  const failed: string[] = []
  for (const [action, accelerator] of Object.entries(hotkeys ?? {}) as [HotkeyAction, string][]) {
    const acc = String(accelerator ?? '').trim()
    if (!acc || registered.has(acc)) continue
    try {
      const ok = globalShortcut.register(acc, () => {
        // 托盘状态或后台播放时也能响应；优先发给主窗口，歌词窗口存在时一并同步
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
        for (const win of wins) win.webContents.send('hotkey:action', action)
      })
      if (ok) registered.add(acc)
      else failed.push(acc)
    } catch {
      failed.push(acc)
    }
  }
  if (failed.length) logger.warn('hotkey register failed', { accelerators: failed })
  return failed
}

/** 注销全部已注册的全局快捷键，退出或设置关闭时调用 */
export function unregisterAllHotkeys(): void {
  for (const acc of registered) {
    try { globalShortcut.unregister(acc) } catch { /* ignore */ }
  }
  registered.clear()
}
