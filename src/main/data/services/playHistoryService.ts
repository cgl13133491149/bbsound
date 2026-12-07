/**
 * play_history 表唯一业务负责人：有效播放去重写入、查询、清理。
 * 播放模块只提交播放事件，不直接执行 INSERT。
 *
 * @file playHistoryService.ts
 * @description 统一播放历史写入与查询，集中有效播放去重，防止重复回调产生多条记录
 * @dependencies ../db、../../../bridge/types
 * @usedBy ipc.ts（records:add / store:get/set playRecords）
 * @note 预加载、获取音源、播放失败、降级和暂停都不产生历史；同一曲目 60 秒内只记一条
 */
import type { PlayRecord } from '../../../bridge/types'
import {
  appendPlayHistory, clearPlayHistory, listPlayHistory, replacePlayHistory,
} from '../db'

const DEDUPE_WINDOW_MS = 60_000
const recent = new Map<string, number>()

/** 播放历史业务门面：有效播放去重写入 / 查询 / 清空 / 整表替换 */
export const playHistoryService = {
  /** 查询全部播放记录（按时间倒序，上限由 db 层控制） */
  list(): PlayRecord[] {
    return listPlayHistory()
  },

  /** 有效播放统一入口：内存 + 数据库双重去重，重启后也不重复写 */
  add(record: PlayRecord): void {
    if (!record?.trackId) return
    const now = Number(record.playedAt) || Date.now()
    const last = recent.get(record.trackId)
    if (last && now - last < DEDUPE_WINDOW_MS) return
    const exists = listPlayHistory()
      .some((r) => r.trackId === record.trackId && now - r.playedAt < DEDUPE_WINDOW_MS)
    if (exists) {
      recent.set(record.trackId, now)
      return
    }
    appendPlayHistory({ ...record, playedAt: now })
    recent.set(record.trackId, now)
  },

  /** 清空播放历史，同时清空内存去重窗口 */
  clear(): void {
    clearPlayHistory()
    recent.clear()
  },

  /** 仅用于备份导入 / 失败回滚 */
  replace(records: PlayRecord[]): void {
    replacePlayHistory(records ?? [])
    recent.clear()
  },
}
