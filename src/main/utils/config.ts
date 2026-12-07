/**
 * 集中配置：所有环境变量与常量在此读取并校验
 * 启动时若关键配置缺失则快速失败
 *
 * @file config.ts
 * @description 集中读取并导出应用配置（开发态、B 站 API 基址、调试开关、UA 与默认请求头）
 * @dependencies electron（app.isPackaged）、process.env
 * @usedBy index.ts、logger.ts、mediaCache.ts、bilibili/client.ts 等主进程模块
 * @note 实际实现中 VITE_BILIBILI_API_BASE 缺失时回退默认值而非快速失败；另导出 passport 登录接口专用 PASSPORT_UA
 */
import { app } from 'electron'

/** 应用配置集合：开发态标记 / API 基址 / 调试开关 / UA / 默认请求头 */
export interface AppConfig {
  isDev: boolean
  bilibiliApiBase: string
  debug: boolean
  userAgent: string
  defaultHeaders: Record<string, string>
}

/**
 * 读取环境变量，缺失时回退默认值。
 * 特例：生产环境下 VITE_BILIBILI_API_BASE 缺失也只回退默认值、不抛错（非致命配置）。
 */
function requiredEnv(key: string, fallback: string): string {
  const value = process.env[key]
  if (!value && process.env.NODE_ENV === 'production' && key === 'VITE_BILIBILI_API_BASE') {
    // 非致命：使用默认值
    return fallback
  }
  return value ?? fallback
}

/** 全局唯一配置对象，模块加载时从环境变量与 app.isPackaged 一次性计算 */
export const config: AppConfig = {
  isDev: !app.isPackaged,
  bilibiliApiBase: requiredEnv('VITE_BILIBILI_API_BASE', 'https://api.bilibili.com'),
  debug: process.env.DEBUG === 'true',
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  defaultHeaders: {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
  },
}

/** B 站 passport 登录接口使用的 App UA */
export const PASSPORT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 BiliApp/6.66.0'
