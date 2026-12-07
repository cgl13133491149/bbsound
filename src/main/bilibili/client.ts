/**
 * B 站 HTTP 请求客户端
 * 统一处理请求头、Cookie、响应解包、错误映射与超时
 *
 * @file client.ts
 * @description 封装 B 站底层请求：请求头/Cookie 注入、{code,data} 解包、超时重试、并发闸门与原始响应获取
 * @dependencies ../utils/config、../system/errors、../system/logger、../data/settingsFile、../data/store、../utils/httpFetch
 * @usedBy bilibili/api.ts、bilibili/wbi.ts
 * @note 并发闸门由设置项 concurrency 控制（默认 3、上限 16）；nav 接口未登录返回 -101 但 wbi_img 有效故特殊放行；业务错误 412/-352 不重试，交给 WBI 层处理
 */
import { config } from '../utils/config'
import { BilibiliApiError, NetworkError, normalizeError } from '../system/errors'
import { logger } from '../system/logger'
import { settingsFileStore } from '../data/settingsFile'
import { localStore, serializeCookie } from '../data/store'
import { httpFetch } from '../utils/httpFetch'

/**
 * 并发闸门：限制同时进行的 B 站请求数（设置项 concurrency，默认 3）。
 * release 时把名额直接移交给等待者，避免「唤醒后一起涌入」超过上限。
 */
let activeRequests = 0
/** 并发闸门等待队列：超额请求挂起，release 时 FIFO 移交给等待者 */
const waiters: Array<() => void> = []

/** 获取并发名额：未达上限直接占用，否则挂起等待 release 移交 */
async function acquireSlot(): Promise<void> {
  const max = Math.max(1, Math.min(16, Number(settingsFileStore.getSettings().concurrency ?? 3)))
  if (activeRequests < max) {
    activeRequests += 1
    return
  }
  await new Promise<void>((resolve) => waiters.push(resolve))
}

/** 释放名额：优先移交给一个等待者（保持活跃数不变），无等待者才递减计数 */
function releaseSlot(): void {
  const next = waiters.shift()
  if (next) next()
  else activeRequests = Math.max(0, activeRequests - 1)
}

/** 底层请求选项：方法 / 查询参数 / 预编码查询串 / 超时 / 是否解包 {code,data} */
interface RequestOptions {
  method?: 'GET' | 'POST'
  params?: Record<string, string | number | undefined>
  /** 已编码的查询字符串，优先于 params */
  queryString?: string
  body?: string
  headers?: Record<string, string>
  /** 是否携带 Cookie */
  skipCookie?: boolean
  timeoutMs?: number
  /** 完整 URL（用于非 api.bilibili.com 的请求） */
  fullUrl?: string
  /** 使用 App UA（passport 登录接口） */
  useAppUa?: boolean
  /** 跳过 {code,data} 解包，直接返回完整 JSON（字幕等接口） */
  rawJson?: boolean
}

/**
 * 底层请求：返回解包后的 data
 */
export async function bilibiliRequest<T>(
  endpoint: string,
  params: Record<string, string | number | undefined> = {},
  options: RequestOptions = {},
): Promise<T> {
  const {
    method = 'GET',
    queryString,
    body,
    headers: extraHeaders = {},
    skipCookie = false,
    fullUrl,
    useAppUa = false,
    rawJson = false,
  } = options
  const settings = settingsFileStore.getSettings()
  const timeoutMs = options.timeoutMs ?? settings.requestTimeoutMs ?? 15000
  const retries = Math.max(0, Math.min(5, Number(settings.requestRetries ?? 1)))

  let url = fullUrl ?? `${config.bilibiliApiBase}${endpoint}`
  if (queryString !== undefined) {
    url += `?${queryString}`
  } else {
    const searchParams = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) searchParams.append(key, String(value))
    }
    const qs = searchParams.toString()
    if (qs) url += `?${qs}`
  }

  const headers: Record<string, string> = {
    ...config.defaultHeaders,
    'User-Agent': useAppUa ? appUa() : config.userAgent,
  }
  if (!skipCookie) {
    const cookie = localStore.getCookieString()
    if (cookie) headers.Cookie = cookie
  }
  Object.assign(headers, extraHeaders)

  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    await acquireSlot()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const requestId = Math.random().toString(36).slice(2, 10)
    try {
      logger.debug('bili request', { method, url: url.split('?')[0], attempt }, requestId)
      const response = await httpFetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new BilibiliApiError(
          `请求失败: ${response.status} ${response.statusText}`,
          response.status,
        )
      }
      const data = (await response.json()) as { code: number; message: string; data: T }
      if (rawJson) return data as T
      // nav 接口在未登录时返回 -101，但 wbi_img 字段有效，特殊放行
      if (endpoint === '/x/web-interface/nav') return data.data
      if (data.code !== 0) {
        // 业务错误（412 / -352 等）不重试，交给上层 WBI 刷新逻辑处理
        throw new BilibiliApiError(data.message || '接口返回错误', data.code)
      }
      return data.data
    } catch (error) {
      lastError = error
      const normalized = normalizeError(error)
      if (normalized instanceof BilibiliApiError) throw normalized
      if (attempt >= retries) {
        if (normalized.type === 'RequestFailedError') {
          throw new NetworkError(`网络请求失败: ${normalized.message}`, error)
        }
        throw error
      }
      // 网络 / 超时失败：等一小会儿再试，次数由设置项控制
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)))
    } finally {
      clearTimeout(timer)
      releaseSlot()
    }
  }
  throw lastError
}

/** 返回原始 Response（用于登录接口读取 Set-Cookie） */
export async function bilibiliRawRequest(
  endpoint: string,
  options: RequestOptions = {},
): Promise<Response> {
  const {
    method = 'GET',
    params = {},
    headers: extraHeaders = {},
    useAppUa = false,
    timeoutMs = settingsFileStore.getSettings().requestTimeoutMs ?? 15000,
  } = options
  // passport 登录接口位于 passport.bilibili.com，其余走 api.bilibili.com
  const base = endpoint.startsWith('http') ? '' : config.bilibiliApiBase
  let url = endpoint.startsWith('http') ? endpoint : `${base}${endpoint}`
  const searchParams = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) searchParams.append(key, String(value))
  }
  const qs = searchParams.toString()
  if (qs) url += `?${qs}`

  const headers: Record<string, string> = {
    ...config.defaultHeaders,
    'User-Agent': useAppUa ? appUa() : config.userAgent,
    ...extraHeaders,
  }
  const cookie = localStore.getCookieString()
  if (cookie) headers.Cookie = cookie

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: options.body,
      signal: controller.signal,
    })
    if (!response.ok) throw new NetworkError(`请求失败: ${response.status}`)
    return response
  } finally {
    clearTimeout(timer)
  }
}

/** 生成请求 UA：默认浏览器 UA，登录接口会改用 PASSPORT_UA */
function appUa(): string {
  return 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 BiliApp/6.66.0'
}

/** 获取 CSRF token（来自 Cookie 中的 bili_jct） */
export function getCsrfToken(): string {
  return localStore.getCookie().bili_jct ?? ''
}

/** 发送带 CSRF 的 POST 请求（x-www-form-urlencoded） */
export async function postWithCsrf<T>(
  endpoint: string,
  payload: Record<string, string | number>,
): Promise<T> {
  const csrf = getCsrfToken()
  const body = new URLSearchParams({ ...payload, csrf })
  return bilibiliRequest<T>(endpoint, {}, { method: 'POST', body: body.toString() })
}

/** 读取当前登录 Cookie 并序列化为请求头字符串 */
export function getCookieString(): string {
  return serializeCookie(localStore.getCookie())
}
