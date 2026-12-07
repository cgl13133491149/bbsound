/**
 * @file CoverImage.tsx
 * @description 统一封面图组件：加载失败时回退到备用封面或内置音符占位图，重要封面支持本地缓存。
 * @dependencies react, ../../../bridge/ipcClient（windowApi.getCachedCover）
 * @usedBy Player.tsx、QueueDrawer.tsx、Sidebar.tsx、TrackList.tsx、TrackCollectionList.tsx、LibraryView.tsx
 * @note src 变化时用 key 强制重建 img，避免切歌后显示旧封面；cachePriority 仅用于当前播放等少量封面，避免一次性写满磁盘。
 */
import { useEffect, useState } from 'react'
import { windowApi } from '../../../bridge/ipcClient'

/**
 * 内嵌音符占位图（SVG data URI）。
 * B 站 CDN 图片偶发 403 / 空地址时用它兜底，避免列表出现一片破图图标。
 */
export const COVER_PLACEHOLDER =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
      '<rect width="64" height="64" rx="8" fill="#24242e"/>' +
      '<path d="M26 44V18l20-4v26" fill="none" stroke="#8b8b9c" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<circle cx="21" cy="45" r="5.5" fill="#8b8b9c"/>' +
      '<circle cx="41" cy="41" r="5.5" fill="#8b8b9c"/>' +
      '</svg>',
  )

interface CoverImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  src?: string
  /** 主封面加载失败时回退（一般传 B 站原封面），保证「图片搜不到就用原封面」 */
  fallbackSrc?: string
  /** 重要封面（当前播放）走本地缓存；列表大量封面不缓存，避免一次性写满磁盘 */
  cachePriority?: boolean
}

/**
 * 统一封面图：地址为空或加载失败时显示占位音符。
 * 仍渲染 <img> 元素，保证既有 CSS（.track-row img 等）选择器继续生效。
 *
 * 关键：src 变化时用 key 强制重建 <img>，否则浏览器会一直显示上一首的旧封面，
 * 直到新图下载完成，造成「切歌后封面更新不及时」。
 * 曲库封面（QQ / 网易云）偶发不可用时，先回退 fallbackSrc（B 站原封面），仍失败才用占位图。
 */
export function CoverImage({ src, fallbackSrc, cachePriority, onError, ...rest }: CoverImageProps) {
  const [failed, setFailed] = useState<Set<string>>(() => new Set())
  const [cached, setCached] = useState<string | null>(null)
  useEffect(() => setFailed(new Set()), [src, fallbackSrc])
  useEffect(() => {
    let active = true
    setCached(null)
    if (cachePriority && src && /^https?:\/\//.test(src)) {
      windowApi.getCachedCover(src).then((url) => { if (active) setCached(url) }).catch(() => {})
    }
    return () => { active = false }
  }, [src, cachePriority])

  const bad = (s: string) => failed.has(s)
  const primarySrc = cached || src
  const finalSrc =
    !primarySrc || bad(primarySrc)
      ? fallbackSrc && !bad(fallbackSrc)
        ? fallbackSrc
        : COVER_PLACEHOLDER
      : primarySrc

  return (
    <img
      alt=""
      {...rest}
      key={finalSrc}
      src={finalSrc}
      referrerPolicy="no-referrer"
      onError={(e) => {
        if (finalSrc !== COVER_PLACEHOLDER) {
          setFailed((prev) => {
            const next = new Set(prev)
            next.add(finalSrc)
            return next
          })
        }
        onError?.(e)
      }}
    />
  )
}
