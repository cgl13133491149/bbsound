/**
 * queue.json：播放队列的持久化文件（独立于 bbsound.db）。
 *
 * 设计：队列常驻渲染进程内存，变更时经 IPC 把快照同步到主进程的内存镜像；
 * 只有应用真正退出（before-quit）才把镜像写入 queue.json。启动 hydrate 阶段
 * 读取该文件恢复队列列表与当前索引，但不自动播放（isPlaying 始终为 false）。
 *
 * @file queueFile.ts
 * @description 管理 queue.json 中播放队列快照（queue / nextUp / currentIndex / currentFromNextUp）的内存镜像与退出落盘
 * @dependencies node:fs、node:path、../../bridge/types、../utils/cacheDir
 * @usedBy ipc.ts（queue:snapshot / queue:restore 通道）、index.ts（before-quit 落盘）
 * @note 只保留展示所需的最小字段；坏文件按空队列处理，不影响启动；写入用 .tmp + rename 原子替换
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PlayMode, QueueSnapshot } from '../../bridge/types'
import { getAppDataDir } from '../utils/cacheDir'

/** 返回 queue.json 的绝对路径：应用数据目录下，与 bbsound.db 同级但不入库 */
const file = () => join(getAppDataDir(), 'queue.json')

const EMPTY: QueueSnapshot = {
  queue: [], nextUp: [], currentIndex: -1, currentFromNextUp: false, playMode: 'sequence', updatedAt: 0,
}

/** 主进程内存镜像：渲染层队列变更时更新，退出时落盘 */
let mirror: QueueSnapshot = EMPTY

/**
 * 从 queue.json 读取并逐字段校验队列快照。
 * 任一字段缺失 / 类型错误时用 EMPTY 的对应值兜底；文件不存在或 JSON 解析失败时
 * 整体返回 EMPTY，保证坏文件不会影响应用启动。
 * @returns 校验后的 QueueSnapshot，永不返回 null
 */
function read(): QueueSnapshot {
  try {
    if (!existsSync(file())) return EMPTY
    const data = JSON.parse(readFileSync(file(), 'utf8')) as Partial<QueueSnapshot>
    return {
      queue: Array.isArray(data.queue) ? data.queue : [],
      nextUp: Array.isArray(data.nextUp) ? data.nextUp : [],
      currentIndex: Number.isFinite(data.currentIndex) ? Number(data.currentIndex) : -1,
      currentFromNextUp: Boolean(data.currentFromNextUp),
      playMode: (data.playMode as PlayMode) || 'sequence',
      updatedAt: Number(data.updatedAt) || 0,
    }
  } catch {
    return EMPTY
  }
}

/**
 * 把队列快照写入 queue.json：先写 .tmp 再 rename 原子替换，避免写一半崩溃留下坏文件。
 * 调用方需自行 try/catch（退出阶段写盘失败不应阻断退出）。
 */
function write(snapshot: QueueSnapshot): void {
  const target = file()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8')
  renameSync(tmp, target)
}

export const queueFileStore = {
  /** 启动时读取 queue.json 恢复队列快照 */
  load(): QueueSnapshot {
    mirror = read()
    return mirror
  },
  /** 渲染层队列变更：只更新内存镜像，不写盘 */
  snapshot(next: QueueSnapshot): void {
    mirror = {
      queue: Array.isArray(next.queue) ? next.queue : [],
      nextUp: Array.isArray(next.nextUp) ? next.nextUp : [],
      currentIndex: Number.isFinite(next.currentIndex) ? next.currentIndex : -1,
      currentFromNextUp: Boolean(next.currentFromNextUp),
      playMode: next.playMode || 'sequence',
      updatedAt: Date.now(),
    }
  },
  /** 应用退出：把内存镜像写入 queue.json */
  flush(): void {
    try { write(mirror) } catch { /* 退出阶段写盘失败不影响退出 */ }
  },
  /** 供 UI 展示 / 排障用：返回 queue.json 的实际落盘路径 */
  getPath(): string {
    return file()
  },
}
