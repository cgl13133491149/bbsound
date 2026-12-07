/**
 * @file useAudio.ts
 * @description 音频播放引擎 hook：加载音频流、受控播放 / 暂停、进度同步、播放结束切歌与桌面歌词推送。
 * @dependencies react（useCallback / useEffect）, ../../../bridge/ipcClient（biliApi）, ../store（useAppStore）, ../utils（resolveTrackMeta）, ../../../bridge/types, window.electronAPI
 * @usedBy App.tsx（提供 seek / togglePlay 给 Player 与 LyricsView）
 * @note 严格单例播放器：Audio 挂在 window.__BBSoundAudio 并使用模块级状态；hardStopAudio 用 load() 彻底 abort 旧流；用 loadSeqRef / intentRef 作废在途请求，防止串音与暂停后音乐复活。歌词取词顺序：lyrics 表生效歌词 > 曲库搜索 > B 站字幕 > 补抓字幕 > 无，lyricsCache 仅为该表镜像；bl_* 是 None 时播放阶段后台补抓一次（每会话每曲最多一次）。
 */
import { useCallback, useEffect } from 'react'
import { biliApi } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import { resolveTrackMeta } from '../utils'
import type { Track } from '../../../bridge/types'

/**
 * 全局唯一播放器：Audio 元素与控制状态全部挂在模块级 / window 上。
 * 无论 StrictMode 双挂载、组件重挂载还是模块被重复加载，整个窗口只会有一个音源和一套控制状态。
 */
function getSharedAudio(): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null
  const w = window as Window & { __BBSoundAudio?: HTMLAudioElement }
  if (!w.__BBSoundAudio) {
    w.__BBSoundAudio = new Audio()
    w.__BBSoundAudio.preload = 'auto'
  }
  return w.__BBSoundAudio
}

/** 模块级共享 Audio 实例，保证全局只有一个播放器 */
const audioRef: { current: HTMLAudioElement | null } = { current: getSharedAudio() }
/** 切歌进行中标记，防止在途的播放回调干扰新曲 */
const switchingRef = { current: false }
/** 加载序号：每次 load 自增，用于作废旧请求返回的回调 */
const loadSeqRef = { current: 0 }
/** 用户播放意图：false 表示当前应处于暂停，防止异步加载完成后自动复活 */
const intentRef = { current: false }
/** 已成功加载的曲目 id，重复点击同一曲时不重新 load */
const loadedTrackIdRef: { current: string | null } = { current: null }

/** pause 只是控制层停止；load 才会真正 abort 已缓冲的旧流，切歌必须调用 */
function hardStopAudio(audio: HTMLAudioElement): void {
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
}

/**
 * 音频播放引擎 hook：返回 seek / togglePlay 等受控入口给 Player 与 LyricsView。
 * 用模块级 ref 维护单例播放器与在途请求作废逻辑，严格防止串音与暂停后音乐复活。
 */
export function useAudio() {
  const state = useAppStore()

  const currentTrack: Track | undefined = state.queue[state.currentIndex]

  /** 加载当前曲目的音频流并开始播放 */
  const loadTrack = useCallback(
    async (track: Track, autoPlay = true) => {
      const store = useAppStore.getState()
      // 每次加载领取一个序号；任何一次 await 回来只要序号变了，就说明用户已切歌 / 暂停，本流程作废
      const seq = ++loadSeqRef.current
      const fresh = () => seq === loadSeqRef.current
      const audio = audioRef.current
      if (audio) {
        // 每次真正加载都先掐断旧流：pause 不够，load() 才会 abort 已缓冲的音频，
        // 否则收藏/合集连续切歌时旧音源可能还在响，表现为两首歌同时播放
        switchingRef.current = true
        hardStopAudio(audio)
        loadedTrackIdRef.current = null
      }
      try {
        switchingRef.current = true
        // 切歌时重算歌词偏移：全局偏移 + 该曲单独保存的偏移
        store.applyTrackLyricsOffset(track.id)
        store.setLyricsLoading(true)
        // 优先用曲库匹配 / 用户手动修改后的歌名歌手，能让歌词匹配更准
        const override = store.metaOverrides[track.id]
        const locked = Boolean(override?.manual || override?.confirmed)
        const meta = resolveTrackMeta(track, store.metaOverrides)
        // 收藏夹 / 动态流等来源的曲目可能没有 cid，先按 bvid 取第一页补齐
        let cid = track.cid
        if (!cid) {
          const pages = await biliApi.pageList(track.bvid).catch(() => [])
          if (!fresh()) return
          cid = pages[0]?.cid ?? 0
        }
        if (!cid) throw new Error('无法获取该视频的分P信息')
        const stream = await biliApi.audioStream(
          track.bvid,
          cid,
          store.settings.audioQuality,
        )
        // 音源请求期间用户可能已切歌或暂停，旧流坚决不应用
        if (!fresh()) return
        // 档位拿不到时主进程已静默降级，不额外提示
        if (!audio) return
        audio.src = stream.url
        loadedTrackIdRef.current = track.id
        audio.load()
        // 始终从头播放：不恢复上次的进度，避免从半中间开始
        audio.currentTime = 0
        audio.volume = store.volume
        store.setCurrentTime(0)

        // 播放只由这一处受控触发。默认失败即暂停并提示、不重试；
        // 只有显式打开 retryOnFailure 时才重试一次，绝不循环触发。
        // 每次 play 前后都复查：暂停意图或切歌都会让在途播放作废。
        if (autoPlay && fresh() && intentRef.current) {
          const attempt = async () => {
            try { await audio.play(); return true } catch { return false }
          }
          let played = await attempt()
          if (!fresh() || !intentRef.current) return
          if (!played && store.settings.retryOnFailure) {
            await new Promise((r) => setTimeout(r, 400))
            if (!fresh() || !intentRef.current) return
            played = await attempt()
          }
          if (!fresh() || !intentRef.current) return
          if (!played) {
            // 播放没起来就别把意图留在「想播」，否则下次点播放会被当成暂停
            intentRef.current = false
            useAppStore.getState().setPlaying(false)
            useAppStore.getState().showToast('播放失败，已暂停（未自动重试）', 'error')
          }
        }
        // 切歌完成，之后的 pause 事件属于用户操作，正常同步状态
        if (!fresh()) return
        switchingRef.current = false

        // 歌词优先级：lyrics 表已生效歌词 > 曲库搜索 > B 站字幕 > 补抓字幕 > 无。
        // lyricsCache 只是 lyrics 表生效槽位的渲染层镜像，不是第二份数据源。
        // 字幕优先读 lyrics.bl_*；仅当 bl_* 是 None（入库没抓到）时，播放阶段后台补抓一次。
        store.setLyrics(null)
        biliApi
          .chapters(track.bvid, cid)
          .then((chs) => { if (fresh()) useAppStore.getState().setChapters(chs) })
          .catch(() => { if (fresh()) useAppStore.getState().setChapters([]) })

        // ① 已生效歌词：source_* 平台歌词，或用户在信息选择里明确选中的字幕。
        // 已落库就直接复用，不重复搜索；选 None（priority=0）时镜像为空，继续往下走。
        const storedLyrics = useAppStore.getState().lyricsCache[track.id]
        if (storedLyrics?.lines?.length) {
          useAppStore.getState().setLyrics(storedLyrics)
          useAppStore.getState().setLyricsLoading(false)
          return
        }

        // ② 曲库搜索优先于字幕：只有本地没有生效歌词时才查 QQ / 网易云 / 酷狗
        if (useAppStore.getState().settings.autoMatchEnabled !== false) {
          try {
            const lyrics = await window.electronAPI.getLyrics(meta.title, meta.artist, locked)
            if (!fresh()) return
            if (lyrics?.lines?.length) {
              const gs = useAppStore.getState()
              gs.setLyrics(lyrics)
              // 搜索词写 lyrics 表 source_*（priority=2）；手动锁定的同时进渲染层缓存
              // 展示名只读库里的 match_* / used_*，不在这里反写
              if (!locked) window.electronAPI.saveSearchLyrics(track.id, lyrics, 0.9).catch(() => {})
              if (locked) gs.setLyricsCache(track.id, lyrics)
              gs.setLyricsLoading(false)
              return
            }
          } catch {
            // 曲库没搜到 / 请求失败：继续走字幕兜底
          }
        }

        // ③ B 站字幕兜底：读 lyrics.bl_*（入库抓取或此前补抓入库的结果）
        const storedSub = await window.electronAPI
          .getLyricsBySource(track.id, 'bilibili_subtitle')
          .catch(() => null)
        if (!fresh()) return
        if (storedSub?.lyric?.lines?.length) {
          const gs = useAppStore.getState()
          const lyric = storedSub.lyric as { lines: { time: number; endTime?: number; text: string }[] }
          gs.setSubtitles(lyric.lines.map((line) => ({
            from: line.time, to: line.endTime ?? line.time + 5, content: line.text,
          })))
          gs.setLyrics(storedSub.lyric)
          gs.setLyricsLoading(false)
          return
        }

        // ④ 库里没有 B 站字幕：后台补抓一次（bl_* 是 None 才抓，主进程每会话每曲最多一次）。
        // 不阻塞取词：先按「无歌词」收尾；补抓成功且仍是本曲、当前仍无歌词时才显示。
        void window.electronAPI.ensureBiliSubtitles(track.id, track.bvid, cid)
          .then((caught) => {
            if (!caught?.lines?.length || !fresh()) return
            const gs = useAppStore.getState()
            // 期间若有别的歌词生效（如曲库搜索迟到）就不覆盖
            if (gs.lyrics?.lines?.length) return
            gs.setSubtitles(caught.lines.map((line) => ({
              from: line.time, to: line.endTime ?? line.time + 5, content: line.text,
            })))
            gs.setLyrics(caught)
            gs.setLyricsLoading(false)
          })
          .catch(() => {})
        useAppStore.getState().setLyrics(null)
        useAppStore.getState().setLyricsLoading(false)
      } catch (error) {
        // 过期请求的报错直接丢弃，别弹提示、别覆盖新曲的加载状态
        if (!fresh()) return
        store.showToast(
          error instanceof Error ? error.message : '加载音频失败',
          'error',
        )
      } finally {
        // 只有当前序号仍属于本流程时才收尾；被新加载 / 暂停作废的流程不碰状态
        if (fresh()) {
          switchingRef.current = false
          store.setLyricsLoading(false)
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )

  // 曲目变化时加载：依赖只放 musicId，不把 isPlaying 放进来触发播放
  // 切换前先把旧 audio 暂停并移除 src，避免上一首的 pause/ended 事件串到新曲造成循环
  useEffect(() => {
    const audio = audioRef.current
    if (!currentTrack) {
      // 没有当前曲目：作废在途加载，避免它稍后又播放
      loadSeqRef.current++
      intentRef.current = false
      loadedTrackIdRef.current = null
      switchingRef.current = true
      if (audio) hardStopAudio(audio)
      return
    }
    // 以 store 的播放状态为准：暂停状态下删掉当前曲让下一首顶上时，不该突然开始播放。
    // 正常切歌保持 isPlaying，loadTrack 领新序号让旧加载作废。
    const shouldPlay = useAppStore.getState().isPlaying
    intentRef.current = shouldPlay
    if (audio) {
      // 先屏蔽旧流的 pause 事件，再用 load() 彻底 abort，防止收藏/合集切歌串音
      switchingRef.current = true
      hardStopAudio(audio)
      useAppStore.getState().setPlaying(false)
    }
    void loadTrack(currentTrack, shouldPlay)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTrack?.id])

  // 绑定 audio 事件
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    const onTimeUpdate = () => {
      const store = useAppStore.getState()
      store.setCurrentTime(audio.currentTime)
      applyVolumeFade(audio, store)
      preloadNextStream(store, audio)
      // 推送桌面歌词
      if (store.settings.showDesktopLyrics) {
        pushDesktopLyrics(store, audio.currentTime)
      }
    }
    const onLoadedMetadata = () => useAppStore.getState().setDuration(audio.duration)
    const onEnded = () => {
      const store = useAppStore.getState()
      // 单曲循环：把 audio 归零重播（src 不变，不会触发 loadTrack）
      // 插队队列优先，且插队曲播完回主上下文，不受单曲循环影响
      if (store.playMode === 'single' && !store.currentFromNextUp && !store.nextUp.length) {
        intentRef.current = true
        audio.currentTime = 0
        void audio.play().catch(() => {})
        store.setCurrentTime(0)
        store.setPlaying(true)
        return
      }
      store.handleEnded()
      // 「播完即停」等路径没有切歌 effect，这里同步意图，保证下次点的是「播放」
      intentRef.current = useAppStore.getState().isPlaying
    }
    const onPlay = () => {
      // 暂停意图下任何 play 事件（含旧流残留）都不允许把状态改回播放
      if (!intentRef.current) {
        audio.pause()
        return
      }
      useAppStore.getState().setPlaying(true)
    }
    const onPause = () => {
      // 切歌加载期间旧 src 的 pause 事件忽略，避免把新曲状态改回暂停
      if (switchingRef.current) return
      useAppStore.getState().setPlaying(false)
    }
    const onError = () => {
      const store = useAppStore.getState()
      intentRef.current = false
      store.showToast('音频加载失败，可能需要登录或该视频不可播放', 'error')
      store.setPlaying(false)
    }

    audio.addEventListener('timeupdate', onTimeUpdate)
    audio.addEventListener('loadedmetadata', onLoadedMetadata)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('error', onError)
    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate)
      audio.removeEventListener('loadedmetadata', onLoadedMetadata)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('error', onError)
    }
  }, [])

  /**
   * 播放/暂停唯一受控入口：
   * 以 intentRef（用户意图）为唯一依据，不用 audio.paused——切歌加载期间 audio 处于暂停态，
   * 若按 paused 判断会把「点暂停」误当成「要播放」。
   * 每次操作都自增序号，作废所有在途的 loadTrack，杜绝暂停后音乐复活 / 多曲串音。
   */
  const togglePlay = useCallback(() => {
    const audio = audioRef.current
    if (!audio) return
    const store = useAppStore.getState()
    if (!store.queue[store.currentIndex]) return
    loadSeqRef.current++
    // 用户已介入，旧的切歌流程不用再屏蔽 pause 事件
    switchingRef.current = false
    if (intentRef.current) {
      // 正在播放 → 暂停
      intentRef.current = false
      audio.pause()
      store.setPlaying(false)
    } else {
      // 暂停 → 播放
      intentRef.current = true
      const track = store.queue[store.currentIndex]
      // 加载中途被暂停时 src 可能还是上一首，重新加载当前曲目而不是续播旧音源
      if (track && loadedTrackIdRef.current !== track.id) {
        void loadTrack(track, true)
      } else if (audio.paused) {
        audio.play().catch(() => { intentRef.current = false; useAppStore.getState().setPlaying(false) })
      }
    }
  }, [])

  // 同步音量
  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = state.volume
  }, [state.volume])

  // 歌词窗口打开时，立即推送一次当前歌词状态
  useEffect(() => {
    return window.electronAPI.onRequestLyricsPush(() => {
      const store = useAppStore.getState()
      const audio = audioRef.current
      const track = store.queue[store.currentIndex]
      const meta = resolveTrackMeta(track, store.metaOverrides)
      window.electronAPI.ipcSendLyrics({
        lyrics: store.lyrics,
        currentTime: audio?.currentTime ?? store.currentTime,
        offset: store.lyricsOffset,
        title: meta.title,
        artist: meta.artist,
        cover: meta.cover,
      })
    })
  }, [])

  const seek = useCallback((time: number) => {
    if (audioRef.current) {
      audioRef.current.currentTime = time
      useAppStore.getState().setCurrentTime(time)
    }
  }, [])

  const skip = useCallback((delta: number) => {
    const audio = audioRef.current
    if (audio) {
      const target = Math.max(0, Math.min(audio.duration || 0, audio.currentTime + delta))
      audio.currentTime = target
    }
  }, [])

  const setRate = useCallback((rate: number) => {
    if (audioRef.current) audioRef.current.playbackRate = rate
  }, [])

  return { audioRef, seek, skip, setRate, togglePlay, currentTrack }
}

/** 推送歌词数据到桌面歌词窗口（节流） */
let lastPush = 0
/** 把当前歌词行与进度推给桌面歌词窗口；100ms 节流，避免高频 IPC */
function pushDesktopLyrics(store: ReturnType<typeof useAppStore.getState>, currentTime: number) {
  const now = Date.now()
  if (now - lastPush < 100) return
  lastPush = now
  const track = store.queue[store.currentIndex]
  const meta = resolveTrackMeta(track, store.metaOverrides)
  window.electronAPI.ipcSendLyrics({
    lyrics: store.lyrics,
    currentTime,
    offset: store.lyricsOffset,
    title: meta.title,
    artist: meta.artist,
    cover: meta.cover,
  })
}

/** 已预热过音源地址的曲目，避免重复请求 */
const preloadedStreams = new Set<string>()

/**
 * 淡入淡出：只在开头 / 结尾 fadeMs 区间线性改变 audio 实际音量，
 * 不修改 store.volume（用户设置的音量保持不变，切歌也沿用）。
 */
function applyVolumeFade(
  audio: HTMLAudioElement,
  store: ReturnType<typeof useAppStore.getState>,
): void {
  const base = store.volume
  const fadeMs = Math.max(0, Number(store.settings.fadeMs ?? 200))
  const dur = Number.isFinite(audio.duration) ? audio.duration : 0
  let gain = 1
  if (fadeMs > 0) {
    const f = fadeMs / 1000
    if (audio.currentTime < f) gain = Math.min(1, Math.max(0, audio.currentTime / f))
    else if (dur > f && audio.currentTime > dur - f) gain = Math.max(0, (dur - audio.currentTime) / f)
  }
  audio.volume = Math.max(0, Math.min(1, base * gain))
}

/** 预加载下一首：提前取音源地址填进主进程 streamCache，不加载音频本体；网络差可关 */
function preloadNextStream(
  store: ReturnType<typeof useAppStore.getState>,
  audio: HTMLAudioElement,
): void {
  if (store.settings.preloadNext === false) return
  const dur = Number.isFinite(audio.duration) ? audio.duration : 0
  if (!dur || audio.currentTime < dur - 20) return
  const next = store.queue[store.currentIndex + 1]
  if (!next || preloadedStreams.has(next.id)) return
  preloadedStreams.add(next.id)
  void (async () => {
    let cid = next.cid
    if (!cid) cid = (await biliApi.pageList(next.bvid).catch(() => []))[0]?.cid ?? 0
    if (!cid) return
    await biliApi.audioStream(next.bvid, cid, store.settings.audioQuality)
  })().catch(() => { preloadedStreams.delete(next.id) })
}
