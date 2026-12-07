/**
 * playlists 表唯一业务负责人：创建、重命名、删除、曲目增删与排序。
 * 歌单成员和顺序只认 cids_json；所有写入都走整份替换的单一路径。
 *
 * @file playlistService.ts
 * @description 统一歌单业务，集中去重、999 首上限、无变化不写库、写后补建 song_cache
 * @dependencies ../store、../db、./songCacheService、./songService、../../../bridge/types
 * @usedBy ipc.ts、renderer 经 IPC 的歌单操作
 * @note 排序只写 playlists.cids_json 与 updated_at，不刷新 song_cache；删除歌单不删除 music / lyrics / 历史
 */
import type { Playlist, Track } from '../../../bridge/types'
import { localStore } from '../store'
import { songCacheService } from './songCacheService'
import { songService } from './songService'

const MAX_TRACKS = 999

/** 从曲目 id 取出整数 cid，歌单成员只认 cid */
function cidOf(track: Track): number {
  // cid 可能是 0（收藏/订阅条目未补页），此时从 id 的 bvid:cid 兜底取真实 cid
  return Number(track?.cid) || Number(String(track?.id ?? '').split(':').pop()) || 0
}

/** 同一歌单同一 cid 只允许一次，批量导入保留首次出现的顺序 */
function normalize(list: Playlist[]): Playlist[] {
  return (list ?? []).map((pl) => {
    const seen = new Set<number>()
    const tracks: Track[] = []
    for (const track of pl.tracks ?? []) {
      const cid = cidOf(track)
      if (!cid || seen.has(cid)) continue
      seen.add(cid)
      // id 的 cid 段必须与真实 cid 一致：否则 songCacheService.ensure(id) 解析到 cid=0
      // 建不起缓存，db.upsertMusic 也会按 id 尾段写进 cid=0 的占位行。
      const idCid = Number(String(track?.id ?? '').split(':').pop()) || 0
      const bvid = track.bvid || String(track?.id ?? '').split(':')[0]
      let normalized: Track = track
      if (cid !== idCid && bvid) normalized = { ...normalized, id: `${bvid}:${cid}`, cid }
      else if (Number(track.cid) !== cid) normalized = { ...normalized, cid }
      tracks.push(normalized)
      if (tracks.length >= MAX_TRACKS) break
    }
    return { ...pl, tracks }
  })
}

/** 结构签名忽略 updatedAt 与展示字段，避免仅因显示名不同反复写库 */
function signature(list: Playlist[]): string {
  return JSON.stringify((list ?? []).map((pl) => ({
    id: pl.id, name: pl.name, type: pl.type ?? 'my', source: pl.source,
    biliFavId: pl.biliFavId ?? null,
    cids: (pl.tracks ?? []).map(cidOf),
  })))
}

/** 歌单业务门面：创建 / 重命名 / 删除 / 曲目增删排序，统一走整份替换写入 */
export const playlistService = {
  current(): Playlist[] {
    return localStore.getPlaylists()
  },

  /** 统一落库入口：结构无变化直接返回，不执行 DELETE/INSERT */
  replace(list: Playlist[]): Playlist[] {
    const next = normalize(list)
    const before = this.current()
    if (signature(next) === signature(before)) return before
    localStore.setPlaylists(next)
    for (const pl of next) {
      for (const track of pl.tracks) {
        const id = track.id || `${track.bvid}:${track.cid}`
        songCacheService.ensure(id)
        // 自动匹配是检查型任务，已有结果会直接复用，重复导入不会重复请求
        void songService.ensureSong(track).catch(() => {})
      }
    }
    return this.current()
  },

  create(name: string, tracks: Track[] = [], source: Playlist['source'] = 'local', type: Playlist['type'] = 'my'): Playlist {
    const now = Date.now()
    const playlist: Playlist = {
      id: `pl-${now}-${Math.random().toString(36).slice(2, 8)}`,
      name, tracks, createdAt: now, updatedAt: now, source, type,
    }
    this.replace([playlist, ...this.current()])
    return playlist
  },

  rename(clientId: string, name: string): void {
    const next = this.current().map((pl) =>
      pl.id === clientId ? { ...pl, name, updatedAt: Date.now() } : pl)
    this.replace(next)
  },

  delete(clientId: string): void {
    this.replace(this.current().filter((pl) => pl.id !== clientId))
  },

  /** 添加曲目按产品规则插到歌单最前面；重复 cid 自动忽略 */
  addTracks(clientId: string, tracks: Track[]): void {
    const next = this.current().map((pl) => {
      if (pl.id !== clientId) return pl
      const existing = new Set(pl.tracks.map(cidOf))
      const adding: Track[] = []
      for (const track of tracks ?? []) {
        const cid = cidOf(track)
        if (!cid || existing.has(cid)) continue
        existing.add(cid)
        adding.push(track)
      }
      if (!adding.length) return pl
      return { ...pl, tracks: [...adding, ...pl.tracks].slice(0, MAX_TRACKS), updatedAt: Date.now() }
    })
    this.replace(next)
  },

  removeTrack(clientId: string, cid: number): void {
    const next = this.current().map((pl) =>
      pl.id === clientId
        ? { ...pl, tracks: pl.tracks.filter((t) => cidOf(t) !== Number(cid)), updatedAt: Date.now() }
        : pl)
    this.replace(next)
  },

  reorderTracks(clientId: string, cids: number[]): void {
    const next = this.current().map((pl) => {
      if (pl.id !== clientId) return pl
      const byCid = new Map(pl.tracks.map((t) => [cidOf(t), t]))
      const tracks: Track[] = []
      for (const cid of cids ?? []) {
        const track = byCid.get(Number(cid))
        if (track) tracks.push(track)
      }
      return { ...pl, tracks, updatedAt: Date.now() }
    })
    this.replace(next)
  },

  reorder(from: number, to: number): void {
    const list = this.current()
    if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return
    const next = list.slice()
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    this.replace(next)
  },
}
