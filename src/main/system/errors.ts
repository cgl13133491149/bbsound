/**
 * 类型化错误体系
 * 所有错误最终序列化为安全的 IPC 响应，绝不向客户端暴露堆栈或内部细节
 *
 * @file errors.ts
 * @description 定义 AppError 及各类子类并提供 normalizeError，把任意异常规范化为可安全序列化到 IPC 的错误
 * @dependencies 无外部依赖（仅 Node Error）
 * @usedBy ipc.ts、bilibili/client.ts、bilibili/api.ts、bilibili/wbi.ts、bilibili/lyrics.ts
 * @note BilibiliApiError 携带 code，client.ts 据此区分业务错误（412/-352 等不重试）与网络错误；AbortError 归一为 RequestFailedError
 */

export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: number = -1,
    public readonly type: string = 'AppError',
    public readonly cause?: unknown,
  ) {
    super(message)
    this.name = type
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      type: this.type,
    }
  }
}

/** B 站业务错误：携带 B 站 code，client.ts 据此区分不重试的业务错误（412/-352 等） */
export class BilibiliApiError extends AppError {
  constructor(message: string, code = -1, cause?: unknown) {
    super(message, code, 'BilibiliApiError', cause)
  }
}

/** 网络层错误：请求超时 / 断网 / 连接失败 */
export class NetworkError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, -1, 'NetworkError', cause)
  }
}

/** 请求失败错误：AbortError 等归一后的失败类型 */
export class RequestFailedError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, -1, 'RequestFailedError', cause)
  }
}

/** 歌词相关错误：搜索 / 解析 / 获取歌词失败 */
export class LyricsError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, -1, 'LyricsError', cause)
  }
}

/** 参数校验错误：IPC 入参不合法时抛出 */
export class ValidationError extends AppError {
  constructor(message: string, cause?: unknown) {
    super(message, -1, 'ValidationError', cause)
  }
}

/** 将任意异常规范化为 AppError */
export function normalizeError(error: unknown): AppError {
  if (error instanceof AppError) return error
  if (error instanceof Error) {
    if (error.name === 'AbortError') return new RequestFailedError('请求已取消', error)
    return new AppError(error.message, -1, 'UnknownError', error)
  }
  return new AppError(String(error), -1, 'UnknownError', error)
}
