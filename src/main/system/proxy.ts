/**
 * 代理设置：跟随系统 / 直连 / 手动。
 * 主进程统一在 session.defaultSession 上应用，设置保存后重新调用即可生效，无需重启。
 *
 * @file proxy.ts
 * @description 根据设置把代理模式应用到 Electron 默认 session（direct / fixed_servers / system）
 * @dependencies electron（session）、../data/settingsFile、./logger
 * @usedBy index.ts（启动时）、ipc.ts（设置保存或 STORE_SET settings 时）
 * @note 仅影响 Electron 会话请求；Node 全局 fetch 不遵守此代理，相关请求由 httpFetch.ts 在手动模式下改用 net.fetch
 */
import { session } from 'electron'
import { settingsFileStore } from '../data/settingsFile'
import { logger } from './logger'

/**
 * 把当前代理设置应用到 Electron 默认 session，调用后立即生效、无需重启。
 * none → direct（直连）；manual 且 URL 非空 → fixed_servers；其余（system/缺省）→ system。
 * setProxy 是异步的，这里不等待完成；失败只记 warn，不影响启动流程。
 * 注意：只作用于 Electron 会话请求，Node 全局 fetch 不遵守，见 httpFetch.ts。
 */
export function applyProxySettings(): void {
  const s = settingsFileStore.getSettings()
  try {
    if (s.proxyMode === 'none') {
      void session.defaultSession.setProxy({ mode: 'direct' })
    } else if (s.proxyMode === 'manual' && s.proxyUrl?.trim()) {
      void session.defaultSession.setProxy({
        mode: 'fixed_servers',
        proxyRules: s.proxyUrl.trim(),
      })
    } else {
      void session.defaultSession.setProxy({ mode: 'system' })
    }
  } catch (error) {
    logger.warn('apply proxy failed', { message: String(error) })
  }
}
