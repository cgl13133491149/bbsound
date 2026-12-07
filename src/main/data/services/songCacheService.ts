/**
 * song_cache 唯一业务负责人：创建、刷新、修复全局展示快照。
 * 其它业务不得自行计算或写入 used_title / used_artist / used_cover。
 *
 * @file songCacheService.ts
 * @description 统一 song_cache 的创建与刷新入口，底层只调用 db.writeSongCache 的低层写入
 * @dependencies ../db
 * @usedBy songService、playlistService、backup 恢复流程
 * @note 写入时机只在入库清洗完成、搜索匹配完成、手动写入/确认（含清除匹配）后；
 *       used_title 优先高置信 cleaned_title，低于阈值才用 bl_title；
 *       used_artist 只认三平台 match_artist，绝不写 UP 主名，无匹配时为 null；
 *       低层写入已做值比较，数据没有变化不执行 UPDATE；
 *       已存在的快照再次加入歌单/队列时不重算，直接作为展示真相回传渲染层复用。
 */
import { ensureSongCache, syncSongCache, writeSongCache } from '../db'

/** song_cache 业务门面：创建 / 刷新 / 显式赋值，唯一允许写 used_* 的入口 */
export const songCacheService = {
  /** 曲目首次进入业务：不存在才建，已存在不覆盖用户改过的展示名 */
  ensure(musicId: string): void {
    if (!musicId) return
    ensureSongCache(musicId)
  },

  /** 入库清洗完成 / 搜索匹配完成 / 手动确认后刷新；内部按 clean_* / match_* 规则重算 */
  refresh(musicId: string): void {
    if (!musicId) return
    syncSongCache(musicId)
  },

  /** 显式指定展示值（仅信息选择面板等明确覆盖场景使用） */
  set(
    cid: number,
    values: { title: string | null; artist: string | null; cover: string | null },
  ): void {
    writeSongCache(cid, values)
  },
}
