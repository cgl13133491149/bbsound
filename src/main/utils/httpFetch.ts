/**
 * 主进程 HTTP 请求入口。
 *
 * Node 全局 fetch 使用 Node 网络栈，不遵守 session.setProxy()；
 * 因此「手动代理」模式下改用 Electron net.fetch（Chromium 网络栈），
 * 让 B 站 API 与曲库搜索请求真正经过代理。
 *
 * 默认（跟随系统 / 直连）仍走全局 fetch，避免改变既有请求行为；
 * 登录接口要读取 Set-Cookie、音源下载要用 Readable.fromWeb，
 * 这两类请求不经过 net.fetch，也就不走手动代理。
 *
 * @file httpFetch.ts
 * @description 主进程统一 HTTP 请求入口，手动代理模式下改用 Electron net.fetch 以走 Chromium 代理设置
 * @dependencies electron（net）、../data/settingsFile
 * @usedBy bilibili/client.ts、bilibili/api.ts、bilibili/lyrics.ts、qqmusic/api.ts
 * @note 只有手动代理模式走 net.fetch；登录接口（读 Set-Cookie）与音源下载（Readable.fromWeb）仍用全局 fetch，不走手动代理
 */
import { net } from 'electron'
import { settingsFileStore } from '../data/settingsFile'

/**
 * 主进程统一 HTTP 入口：仅当代理模式为 manual 且 URL 非空时改用 Electron net.fetch
 * （Chromium 网络栈，遵守 session.setProxy），其余情况用 Node 全局 fetch 保持既有行为。
 * 登录接口（需读 Set-Cookie）与音源下载（需 Readable.fromWeb）不走本函数，故仍不受手动代理影响。
 */
export function httpFetch(input: string, init?: RequestInit): Promise<Response> {
  const s = settingsFileStore.getSettings()
  if (s.proxyMode === 'manual' && s.proxyUrl?.trim()) {
    return net.fetch(input, init)
  }
  return fetch(input, init)
}
