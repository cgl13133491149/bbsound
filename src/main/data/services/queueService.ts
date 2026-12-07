/**
 * 播放队列业务负责人：校验快照、维护主进程内存镜像、调度 queue.json 落盘。
 * 队列不写 SQLite，不修改 music / lyrics / song_cache。
 *
 * @file queueService.ts
 * @description 统一队列快照校验与持久化调度，具体文件读写委托 queueFile.ts
 * @dependencies ../queueFile、../../../bridge/types
 * @usedBy ipc.ts（queue:snapshot / queue:restore）、index.ts（退出 flush）
 * @note 启动恢复只还原列表与索引，不自动播放；队列排序只改内存，持久化写 queue.json
 */
import type { PlayMode, QueueSnapshot, Track } from '../../../bridge/types'
import { queueFileStore } from '../queueFile'

const MODES: PlayMode[] = ['sequence', 'loop', 'single', 'shuffle']

/**
 * 过滤队列快照里的曲目数组：只保留对象且带 bvid 或 cid 的项，脏数据直接丢弃。
 * 队列只需要能定位到视频的最小字段，缺 bvid/cid 的项无法播放也没有保留价值。
 */
function normalizeTracks(value: unknown): Track[] {
  return Array.isArray(value)
    ? value.filter((t): t is Track => Boolean(t && typeof t === 'object' && (t.bvid || t.cid)))
    : []
}

/**
 * 校验并归一化外部传入的队列快照：
 * - queue / nextUp 走 normalizeTracks 过滤；
 * - currentIndex 越界或非整数时归为 -1（表示无当前曲）；
 * - playMode 只认四种合法值，否则回退 sequence；
 * - updatedAt 强制刷新为当前时间。
 * 所有队列写入路径都先过这里，保证主进程内存镜像始终是合法快照。
 */
function validate(snapshot: QueueSnapshot): QueueSnapshot {
  const queue = normalizeTracks(snapshot?.queue)
  const nextUp = normalizeTracks(snapshot?.nextUp)
  const rawIndex = Number(snapshot?.currentIndex)
  const currentIndex = Number.isFinite(rawIndex) && rawIndex >= 0 && rawIndex < queue.length
    ? Math.floor(rawIndex) : -1
  const playMode: PlayMode = MODES.includes(snapshot?.playMode) ? snapshot.playMode : 'sequence'
  return {
    queue, nextUp, currentIndex,
    currentFromNextUp: Boolean(snapshot?.currentFromNextUp),
    playMode,
    updatedAt: Date.now(),
  }
}

export const queueService = {
  /** 渲染层队列变更只更新主进程内存镜像，不写盘 */
  snapshot(snapshot: QueueSnapshot): void {
    queueFileStore.snapshot(validate(snapshot))
  },

  /** 启动恢复：读取 queue.json，坏数据按空队列处理 */
  restore(): QueueSnapshot {
    return validate(queueFileStore.load())
  },

  /** 应用退出时统一落盘 */
  flush(): void {
    queueFileStore.flush()
  },

  /** 纯内存队列操作，供后续把队列权威状态收敛到主进程时复用 */
  enqueue(snapshot: QueueSnapshot, tracks: Track[]): QueueSnapshot {
    return validate({ ...snapshot, queue: [...normalizeTracks(snapshot?.queue), ...normalizeTracks(tracks)] })
  },

  /** 把曲目插到「下一首播放」队首（多首按传入顺序依次插队，优先消费） */
  enqueueNext(snapshot: QueueSnapshot, tracks: Track[]): QueueSnapshot {
    return validate({ ...snapshot, nextUp: [...normalizeTracks(tracks), ...normalizeTracks(snapshot?.nextUp)] })
  },

  /** 按主队列下标移除曲目，并把 currentIndex 收敛到新的合法范围 */
  remove(snapshot: QueueSnapshot, index: number): QueueSnapshot {
    const queue = normalizeTracks(snapshot?.queue).filter((_, i) => i !== index)
    return validate({ ...snapshot, queue, currentIndex: Math.min(snapshot.currentIndex, queue.length - 1) })
  },

  /** 主队列内拖拽排序：下标越界时原样返回校验后的快照 */
  reorder(snapshot: QueueSnapshot, from: number, to: number): QueueSnapshot {
    const queue = normalizeTracks(snapshot?.queue)
    if (from < 0 || to < 0 || from >= queue.length || to >= queue.length) return validate(snapshot)
    const next = queue.slice()
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    return validate({ ...snapshot, queue: next })
  },

  /** 清空队列与插队列表并复位播放位置，保留 playMode */
  clear(snapshot: QueueSnapshot): QueueSnapshot {
    return validate({ ...snapshot, queue: [], nextUp: [], currentIndex: -1, currentFromNextUp: false })
  },
}
