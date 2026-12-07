/**
 * 结构化 JSON 日志
 * 不记录 Cookie、令牌与隐私数据；每条日志携带 requestId 便于追踪
 *
 * @file logger.ts
 * @description 提供按级别输出的结构化 JSON 日志器，写入前自动脱敏敏感字段
 * @dependencies ../utils/config
 * @usedBy index.ts、ipc.ts、hotkeys.ts、proxy.ts、mediaCache.ts、bilibili/client.ts、qqmusic/api.ts
 * @note debug 级别仅在 config.debug 开启时输出；字段名含 cookie/token/password/secret/authorization 的值替换为 [REDACTED]
 */
import { config } from '../utils/config'

/** 日志级别：debug 仅调试开关开启时输出，error 走 console.error，其余走 console.log */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/**
 * 写日志前的脱敏处理：Error 只保留 name/message 防止堆栈外泄；对象的敏感字段（键名含
 * cookie/token/password/secret/authorization，忽略大小写）值替换为 [REDACTED]。
 * 仅处理一层对象，不递归，避免深层结构影响日志性能。
 */
function safe(value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value)) {
      if (/cookie|token|password|secret|authorization/i.test(key)) {
        result[key] = '[REDACTED]'
      } else {
        result[key] = v
      }
    }
    return result
  }
  return value
}

/** 日志器实现：四个级别方法统一走 emit，写前脱敏，按级别选 console 输出 */
class Logger {
    /**
     * 内部统一出口：组装结构化 JSON 行并按级别选 console 方法。
     * debug 级别在 config.debug 关闭时直接丢弃；requestId 用于把一次请求的日志串起来。
     */
  private emit(level: LogLevel, message: string, meta?: Record<string, unknown>, requestId?: string) {
    if (!config.debug && level === 'debug') return
    const entry = {
      ts: new Date().toISOString(),
      level,
      message,
      ...(requestId ? { requestId } : {}),
      ...(meta ? { meta: safe(meta) } : {}),
    }
    const line = JSON.stringify(entry)
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
  }

    /** 输出调试日志（仅 config.debug 开启时可见） */
  debug(message: string, meta?: Record<string, unknown>, requestId?: string) {
    this.emit('debug', message, meta, requestId)
  }
    /** 输出常规信息日志 */
  info(message: string, meta?: Record<string, unknown>, requestId?: string) {
    this.emit('info', message, meta, requestId)
  }
    /** 输出警告日志（console.warn） */
  warn(message: string, meta?: Record<string, unknown>, requestId?: string) {
    this.emit('warn', message, meta, requestId)
  }
    /** 输出错误日志（console.error） */
  error(message: string, meta?: Record<string, unknown>, requestId?: string) {
    this.emit('error', message, meta, requestId)
  }
}

export const logger = new Logger()
