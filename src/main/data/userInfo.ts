/**
 * user-info.json：登录 Cookie、用户信息、WBI 密钥。
 * Cookie 用 Electron safeStorage 加密后落盘，不明文裸存；
 * 系统钥匙串不可用时降级为明文，并在文件里标记 encrypted=false。
 *
 * @file userInfo.ts
 * @description 管理 user-info.json 中登录 Cookie（加密存储）、用户信息与 WBI 密钥的读写
 * @dependencies electron（safeStorage）、node:fs、node:path、../../bridge/types（UserInfo 类型）、../utils/cacheDir
 * @usedBy store.ts（localStore 的 Cookie / UserInfo / WBI 读写门面）
 * @note 写入采用 .tmp + rename 原子替换；safeStorage 不可用时降级明文并置 encrypted=false
 */
import { safeStorage } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { UserInfo } from '../../bridge/types'
import { getAppDataDir } from '../utils/cacheDir'

/** user-info.json 结构版本；文件本身不做旧版迁移，仅作记录 */
export const USER_INFO_SCHEMA_VERSION = 1

/** B 站 WBI 签名密钥对：img_key / sub_key 及抓取时间，按当天缓存 */
export interface WbiKeys {
  img_key: string
  sub_key: string
  fetchedAt: number
}

interface CookieEnvelope {
  encrypted: boolean
  /** encrypted=true 时是 base64 密文；否则是 JSON 字符串化的 Cookie 对象 */
  data: string
}

interface UserInfoFile {
  schema_version: number
  bilibiliCookie: CookieEnvelope
  userInfo: UserInfo | null
  wbiKeys: WbiKeys | null
}

const file = () => join(getAppDataDir(), 'user-info.json')

/** 文件不存在 / 损坏时的默认结构：空 Cookie 信封、无用户信息、无 WBI 密钥 */
function defaults(): UserInfoFile {
  return {
    schema_version: USER_INFO_SCHEMA_VERSION,
    bilibiliCookie: { encrypted: false, data: '{}' },
    userInfo: null,
    wbiKeys: null,
  }
}

/** 读取 user-info.json；解析失败回退 defaults，绝不让坏文件阻断登录态读取 */
function read(): UserInfoFile {
  try {
    if (!existsSync(file())) return defaults()
    const data = JSON.parse(readFileSync(file(), 'utf8')) as UserInfoFile
    return data
  } catch {
    return defaults()
  }
}

/** 原子写入 user-info.json（.tmp + rename） */
function write(data: UserInfoFile): void {
  const target = file()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, target)
}

/** 序列化 Cookie 对象为请求头字符串 */
export function serializeCookie(cookie: Record<string, string>): string {
  return Object.entries(cookie)
    .map(([key, value]) => `${key}=${value}`)
    .join('; ')
}

/** 从完整 Cookie 字符串解析为对象 */
export function parseCookie(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const pair of (raw ?? '').split(';')) {
    const idx = pair.indexOf('=')
    if (idx > 0) {
      const key = pair.slice(0, idx).trim()
      const value = pair.slice(idx + 1).trim()
      if (key) result[key] = value
    }
  }
  return result
}

/**
 * 加密 Cookie 后封装成信封：safeStorage 可用时用系统钥匙串加密并 base64 编码，
 * 不可用或出错时降级明文，encrypted=false 标记方便读取端走明文分支。
 */
function encryptCookie(cookie: Record<string, string>): CookieEnvelope {
  const plain = JSON.stringify(cookie)
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { encrypted: true, data: safeStorage.encryptString(plain).toString('base64') }
    }
  } catch {
    // 系统钥匙串不可用（部分 Linux / 沙箱环境），降级明文
  }
  return { encrypted: false, data: plain }
}

/**
 * encryptCookie 的逆操作：按信封标记解密 / 直读，解析失败返回空对象，
 * 避免 Cookie 损坏导致依赖登录态的请求整体崩掉。
 */
function decryptCookie(env: CookieEnvelope): Record<string, string> {
  try {
    const plain = env.encrypted
      ? safeStorage.decryptString(Buffer.from(env.data, 'base64'))
      : env.data
    const parsed = JSON.parse(plain)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export const userInfoStore = {
    /** 读取并解密 Cookie 字典 */
  getCookie(): Record<string, string> {
    return decryptCookie(read().bilibiliCookie)
  },
    /** 加密写入 Cookie，保留文件里的用户信息与 WBI 密钥 */
  setCookie(cookie: Record<string, string>): void {
    const data = read()
    data.bilibiliCookie = encryptCookie(cookie)
    write(data)
  },
    /** 退出登录：清空 Cookie 与用户信息，保留 WBI 密钥 */
  clearCookie(): void {
    const data = read()
    data.bilibiliCookie = encryptCookie({})
    data.userInfo = null
    write(data)
  },
    /** 读取 Cookie 并序列化为请求头字符串 */
  getCookieString(): string {
    return serializeCookie(this.getCookie())
  },
    /** 读取当前登录用户信息，未登录返回 null */
  getUserInfo(): UserInfo | null {
    return read().userInfo
  },
    /** 写入 / 清空用户信息，保留 Cookie 与 WBI 密钥 */
  setUserInfo(info: UserInfo | null): void {
    const data = read()
    data.userInfo = info
    write(data)
  },
    /** 读取缓存的 WBI 密钥，未抓取返回 null */
  getWbiKeys(): WbiKeys | null {
    return read().wbiKeys
  },
    /** 写入 / 清空 WBI 密钥，保留 Cookie 与用户信息 */
  setWbiKeys(keys: WbiKeys | null): void {
    const data = read()
    data.wbiKeys = keys
    write(data)
  },
}

/** 供 UI 展示 / 排障用：返回 user-info.json 的实际落盘路径 */
export function getUserInfoPath(): string {
  return file()
}
