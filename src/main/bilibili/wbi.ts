/**
 * B 站 WBI 签名算法
 * 参考官方网页端的 mixinKey 重排 + MD5 签名
 *
 * @file wbi.ts
 * @description 实现 WBI mixinKey 重排与 MD5 签名，提供签名失败自动刷新重试的请求封装
 * @dependencies md5、../system/errors、../data/store、./client
 * @usedBy bilibili/api.ts（wbiRequest 用于搜索、playurl、字幕、动态等需签名接口）
 * @note img_key/sub_key 按当天缓存在 localStore；遇到 412/-352/-403 视为签名失效，清缓存后最多重试一次
 */
import md5 from 'md5'
import { BilibiliApiError } from '../system/errors'
import { localStore } from '../data/store'
import { bilibiliRequest } from './client'

/** mixinKey 字符重排表 */
const mixinKeyEncTab = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14,
  39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6,
  63, 57, 62, 11, 36, 20, 34, 44, 52,
]

/**
 * WBI mixinKey：把 img_key+sub_key 拼接后，按官方固定重排表取前 32 位。
 * 重排表是网页端写死的常量，变动需同步这里。
 */
function getMixinKey(orig: string): string {
  return mixinKeyEncTab
    .map((n) => orig[n])
    .join('')
    .slice(0, 32)
}

/**
 * 对请求参数签名：注入 wts 时间戳、按 key 排序、过滤特殊字符后拼上 mixinKey 做 MD5，
 * 返回 w_rid。调用方把 wts/w_rid 附回 query 即可通过 WBI 校验。
 */
function encWbi(params: Record<string, string | number>, imgKey: string, subKey: string): string {
  const mixinKey = getMixinKey(imgKey + subKey)
  const currTime = Math.round(Date.now() / 1000)
  const chrFilter = /[!'()*]/g

  const merged: Record<string, string | number> = { ...params, wts: currTime }
  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const value = String(merged[key]).replace(chrFilter, '')
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
    })
    .join('&')

  const wbiSign = md5(query + mixinKey)
  return `${query}&w_rid=${wbiSign}`
}

/** 判断缓存的 WBI 密钥抓取时间是否为今天（按本地日期），过期则需重新抓取 */
function isSameDay(timestamp: number): boolean {
  const d = new Date(timestamp)
  const now = new Date()
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  )
}

/** 获取 img_key / sub_key，当天缓存；force=true 时跳过缓存重新拉取 */
async function getWbiKeys(force = false): Promise<{ img_key: string; sub_key: string }> {
  const cached = localStore.getWbiKeys()
  if (!force && cached && isSameDay(cached.fetchedAt)) {
    return { img_key: cached.img_key, sub_key: cached.sub_key }
  }

  const res = await bilibiliRequest<{
    wbi_img: { img_url: string; sub_url: string }
  }>('/x/web-interface/nav', {}, { skipCookie: false })

  const { img_url, sub_url } = res.wbi_img
  const imgKey = img_url.slice(img_url.lastIndexOf('/') + 1, img_url.lastIndexOf('.'))
  const subKey = sub_url.slice(sub_url.lastIndexOf('/') + 1)
  if (!imgKey || !subKey) {
    throw new BilibiliApiError('获取 WBI 密钥失败')
  }
  localStore.setWbiKeys({ img_key: imgKey, sub_key: subKey, fetchedAt: Date.now() })
  return { img_key: imgKey, sub_key: subKey }
}

/** 返回带 WBI 签名的查询字符串 */
export async function getWbiEncodedParams(
  params: Record<string, string | number>,
  forceRefresh = false,
): Promise<string> {
  const { img_key, sub_key } = await getWbiKeys(forceRefresh)
  return encWbi(params, img_key, sub_key)
}

/** 清空 WBI 缓存（密钥每日更新，异常时可强制刷新） */
export function clearWbiCache(): void {
  localStore.setWbiKeys(null)
}

/** 412 / -352 / -403 都视为签名失效或风控，需要刷新密钥重试 */
export function isWbiSignError(error: unknown): boolean {
  if (error instanceof BilibiliApiError) {
    return [412, -352, -403].includes(error.code) || /-352|412|签名/.test(error.message)
  }
  if (error instanceof Error) return /-352|412|签名/.test(error.message)
  return false
}

type RequestOptions = Omit<Parameters<typeof bilibiliRequest>[2], 'queryString'>

/** 带签名失败自动刷新重试的 WBI 请求，签名失败最多重试一次 */
export async function wbiRequest<T>(
  params: Record<string, string | number>,
  endpoint: string,
  options: RequestOptions = {},
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const query = await getWbiEncodedParams(params, attempt > 0)
    try {
      return await bilibiliRequest<T>(endpoint, {}, { ...options, queryString: query })
    } catch (error) {
      if (attempt === 0 && isWbiSignError(error)) {
        clearWbiCache()
        continue
      }
      throw error
    }
  }
  throw new BilibiliApiError('WBI 签名失败')
}
