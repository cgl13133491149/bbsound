/**
 * B 站 API 端点服务
 * 每个方法对应一个具体业务端点，控制器（IPC）只做参数转发
 *
 * @file api.ts
 * @description B 站业务 API 端点集合：搜索/播放流/字幕/收藏/登录/评论/链接解析等，供 IPC 层直接转发
 * @dependencies crypto、../../bridge/types、../system/errors、../utils/httpFetch、../data/store、./client、./wbi
 * @usedBy ipc.ts（dispatchBili 分发）、qqmusic/api.ts（搜索视频与详情/分P）
 * @note 需 WBI 签名的接口走 wbiRequest；getPageDuration 按 bvid 缓存 pagelist 10 分钟以修正多P合集总时长；登录态每次主动校验，失败回退本地缓存
 */
import { constants, publicEncrypt } from 'crypto'
import {
  AUDIO_QUALITY_TIERS,
  DEFAULT_AUDIO_QUALITY,
  type AudioStream,
  type GeetestValidate,
  type HotSearch,
  type LoginQrcode,
  type SearchVideo,
  type SmsCaptcha,
  type SubtitleItem,
  type UserInfo,
  type VideoChapter,
  type VideoPage,
  type WebLoginKey,
} from '../../bridge/types'
import { BilibiliApiError } from '../system/errors'
import { httpFetch } from '../utils/httpFetch'
import { localStore, parseCookie } from '../data/store'
import { bilibiliRequest, bilibiliRawRequest } from './client'
import { wbiRequest } from './wbi'

/** 去掉 B 站搜索结果里的高亮标签（<em class="keyword"> 等） */
function stripHtml(raw: string): string {
  return (raw ?? '').replace(/<[^>]+>/g, '').trim()
}

/**
 * 解析真实的用户 mid。
 * 冷启动时渲染层可能还没 hydrate 完 user 就先发起请求，直接传 0 会让
 * /x/v3/fav/folder/created/list-all 返回「请求错误」，导致「我的收藏」显示 0 个收藏夹。
 * 依次回退：传入值 → 本地缓存 userInfo → Cookie 里的 DedeUserID（B 站登录态必带）。
 */
function resolveUserMid(userMid: number): number {
  const direct = Number(userMid)
  if (Number.isFinite(direct) && direct > 0) return direct
  const cached = localStore.get('userInfo')
  const fromCache = Number(cached?.mid)
  if (Number.isFinite(fromCache) && fromCache > 0) return fromCache
  const cookie = localStore.getCookie()
  const fromCookie = Number(cookie?.DedeUserID ?? 0)
  if (Number.isFinite(fromCookie) && fromCookie > 0) return fromCookie
  return 0
}

/** 搜索视频 */
export async function searchVideos(
  keyword: string,
  page = 1,
  options: { skipCookie?: boolean } = {},
): Promise<{ result: SearchVideo[]; numPages: number }> {
  const res = await wbiRequest<{
    result: SearchVideo[]
    numPages: number
  }>({
    keyword,
    search_type: 'video',
    page: String(page),
  }, '/x/web-interface/wbi/search/type', { skipCookie: options.skipCookie ?? false })
  res.result = (res.result ?? [])
    .filter((item) => item.bvid && item.type !== 'ketang')
    .map((item) => ({ ...item, title: stripHtml(item.title), author: stripHtml(item.author) }))
  return res
}

/** 获取视频详情（标题、UP主、封面、分P、章节等） */
export async function getVideoDetails(bvid: string): Promise<any> {
  return bilibiliRequest('/x/web-interface/view', { bvid })
}

/** 获取分P列表 */
export async function getPageList(bvid: string): Promise<VideoPage[]> {
  return bilibiliRequest<VideoPage[]>('/x/player/pagelist', { bvid })
}

/**
 * 按 bvid 缓存分P列表：同一合集的多首歌只需请求一次 pagelist。
 * 10 分钟过期，避免长期驻留导致分P更新后拿不到新数据。
 */
const pageListCache = new Map<string, { at: number; pages: VideoPage[] }>()

/**
 * 取某个分P的单曲时长（秒）。
 * B 站 videoDetails.duration / 收藏夹 media.duration 对多P视频给的是「整个合集的总时长」，
 * 会出现 667:37 这种值；必须按 cid 从 pagelist 取该 P 自己的 duration。
 */
export async function getPageDuration(bvid: string, cid: number): Promise<number | null> {
  if (!bvid || !cid) return null
  const cached = pageListCache.get(bvid)
  let pages = cached && Date.now() - cached.at < 600_000 ? cached.pages : undefined
  if (!pages) {
    try {
      pages = await getPageList(bvid)
    } catch {
      return null
    }
    pageListCache.set(bvid, { at: Date.now(), pages })
  }
  const hit = pages.find((p) => p.cid === cid)
  return hit && hit.duration > 0 ? Math.round(hit.duration) : null
}

/** 获取原始播放流信息（含 dash / durl） */
async function getPlayUrlRaw(bvid: string, cid: number, audioQuality: number) {
  return wbiRequest<any>({
    bvid,
    cid: String(cid),
    fnval: '4048',
    fnver: '0',
    fourk: '1',
    qn: '64',
    qlt: String(audioQuality),
    voice_balance: '1',
  }, '/x/player/wbi/playurl')
}

/** 在 B 站返回的 dash 数据里按档位找音轨：普通音轨 / 杜比 / Hi-Res */
function findDashAudio(dash: any, quality: number): any | null {
  if (!dash) return null
  const normal = (dash.audio ?? []).find((a: any) => a?.id === quality)
  if (normal) return normal
  if (quality === 30250) return dash.dolby?.audio?.[0] ?? null
  if (quality === 30251) return dash.flac?.audio ?? null
  return null
}

/**
 * 获取音频流：以所选档位为上限自动取可用音轨。
 * 例如选 Hi-Res 但该视频没有无损音轨，会依次尝试杜比 → 192k → 132k → 64k；
 * 若所选低档位不存在，则向上找最低的可用档位兜底，避免播放失败。
 */
export async function getAudioStream(
  bvid: string,
  cid: number,
  audioQuality: number = DEFAULT_AUDIO_QUALITY,
): Promise<AudioStream> {
  const res = await getPlayUrlRaw(bvid, cid, 30280)
  const { dash, durl } = res
  const expiresAt = Date.now() + 55 * 60 * 1000 // B 站流约 1 小时有效，预留 5 分钟

  const values = AUDIO_QUALITY_TIERS.map((t) => t.value as number)
  const start = Math.max(0, values.indexOf(audioQuality))
  const ordered = [
    ...values.slice(0, start + 1).reverse(), // 从所选档位逐级降级
    ...values.slice(start + 1),              // 降级都拿不到时向上兜底
  ]
  for (const quality of ordered) {
    const audio = findDashAudio(dash, quality)
    const url = audio?.baseUrl || audio?.base_url
    if (!url) continue
    return {
      url,
      quality: audio.id ?? quality,
      type: 'dash',
      expiresAt,
      backupUrls: audio.backup_url ?? [],
    }
  }

  // 兼容 durl（老接口，通常是 mp4 封装）
  if (durl?.[0]?.url) {
    return {
      url: durl[0].url,
      quality: 114514,
      type: 'mp4',
      expiresAt,
      backupUrls: (durl[0].backup_url ?? []).map((b: any) => b.url),
    }
  }
  throw new BilibiliApiError('未找到可用的音频流')
}

/** 获取视频字幕列表 */
export async function getSubtitles(bvid: string, cid: number): Promise<SubtitleItem[]> {
  const res = await wbiRequest<any>({ bvid, cid: String(cid) }, '/x/player/wbi/v2')
  const subtitles = res?.subtitle?.subtitles ?? []
  if (!subtitles.length) return []
  const subUrl = subtitles[0].subtitle_url
  const fullUrl = subUrl.startsWith('http') ? subUrl : `https:${subUrl}`
  const body = await bilibiliRequest<{ body: SubtitleItem[] }>('', {}, { fullUrl, rawJson: true })
  return body.body ?? []
}

/** 获取视频章节（view 接口返回的 chapters / 或纯视频用 pages 推断） */
export async function getChapters(bvid: string, cid: number): Promise<VideoChapter[]> {
  const res = await bilibiliRequest<any>('/x/web-interface/view', { bvid })
  const raw = res?.chapters ?? []
  if (!raw.length) return []
  const chapters: VideoChapter[] = []
  for (const chapter of raw) {
    if (chapter.cid !== cid) continue
    for (const item of chapter.chapters ?? []) {
      chapters.push({ from: item.from ?? 0, to: item.to ?? 0, title: item.title ?? '' })
    }
  }
  return chapters
}

/** 获取收藏夹列表（列表接口不带封面，逐个补 folder/info 的 cover） */
export async function getFavoritePlaylists(userMid: number): Promise<any[]> {
  const res = await bilibiliRequest<{ list: any[] }>(
      '/x/v3/fav/folder/created/list-all',
      { up_mid: resolveUserMid(userMid) },
  )
  const list = res?.list ?? []

  // list-all 不返回封面，用 folder/info 并发补齐；失败的不阻塞列表
  const withCover = await Promise.all(
      list.map(async (folder) => {
        try {
          const info = await bilibiliRequest<{ cover?: string }>(
              '/x/v3/fav/folder/info',
              { media_id: folder.id },
          )
          return { ...folder, cover: info?.cover || folder.cover }
        } catch {
          return folder
        }
      }),
  )
  return withCover
}


/** 获取收藏夹内容 */
export async function getFavoriteContents(favoriteId: number, pn = 1): Promise<any> {
  return bilibiliRequest('/x/v3/fav/resource/list', {
    media_id: favoriteId,
    pn,
    ps: 40,
  })
}

/** 获取追更合集列表 */
export async function getCollections(userMid: number, pn = 1): Promise<any> {
  return bilibiliRequest('/x/v3/fav/folder/collected/list', {
    pn,
    ps: 20,
    up_mid: resolveUserMid(userMid),
    platform: 'web',
  })
}

/** 获取合集（season）全部内容 */
export async function getCollectionContents(seasonId: number): Promise<any> {
  return bilibiliRequest('/x/space/fav/season/list', {
    season_id: seasonId,
    ps: 100,
    pn: 1,
  })
}

/**
 * 获取稍后再看列表
 * 注意：/x/v2/watchlater/list 已下线（返回 HTML 404），正确端点是 /x/v2/history/toview
 */
export async function getWatchLater(): Promise<any[]> {
  const res = await bilibiliRequest<{ list: any[] }>('/x/v2/history/toview')
  return res?.list ?? []
}

/**
 * 获取关注 UP 主的近期投稿
 * 注意：旧接口 /x/web-interface/dynamic/region 已固定返回 -400「请求错误」，
 * 改用动态视频流接口（需 WBI 签名），并把结构统一成前端通用的列表项
 */
export async function getFollowingVideos(pn = 1): Promise<any[]> {
  const res = await wbiRequest<{ items: any[] }>({
    type: 'video',
    page: String(pn),
    offset: '',
    features: 'itemOpusStyle',
    web_location: '333.999',
  }, '/x/polymer/web-dynamic/v1/feed/all')
  return (res?.items ?? []).flatMap((item: any) => {
    const archive = item?.modules?.module_dynamic?.major?.archive
    if (!archive?.bvid) return []
    return [
      {
        bvid: archive.bvid,
        title: archive.title ?? '',
        author: item?.modules?.module_author?.name ?? '',
        pic: archive.cover ?? '',
        // dynamic 接口给的是 "mm:ss" 文本，toTrack 能直接吃字符串
        duration: archive.duration_text ?? '',
        cid: archive.cid,
        mid: item?.modules?.module_author?.mid,
      },
    ]
  })
}

/**
 * 获取指定 UP 主的投稿（需 WBI 签名，否则 412）
 * 备注：该接口 B 站风控较严，无 buvid3 cookie 时可能返回 -352「风控校验失败」；
 * 目前前端未使用，保留备用
 */
export async function getUserVideos(mid: number, pn = 1): Promise<any> {
  return wbiRequest({
    mid: String(mid),
    pn: String(pn),
    ps: '30',
    order: 'pubdate',
    platform: 'web',
  }, '/x/space/wbi/arc/search')
}

/** 获取热搜 */
export async function getHotSearches(): Promise<HotSearch[]> {
  const res = await bilibiliRequest<{ trending: { list: HotSearch[] } }>(
    '/x/web-interface/search/square',
    { limit: 10 },
  )
  return res?.trending?.list ?? []
}

/** 获取搜索建议 */
export async function getSearchSuggestions(term: string): Promise<any[]> {
  const res = await bilibiliRawRequest('https://s.search.bilibili.com/main/suggest', {
    params: { main_ver: 'v1', term },
  })
  const data = (await res.json()) as { code: number; result: { tag: any[] } }
  return data.result?.tag ?? []
}

/** 获取登录用户信息 */
export async function getUserInfo(): Promise<UserInfo> {
  const nav = await bilibiliRequest<any>('/x/web-interface/nav', {}, { skipCookie: false })
  if (!nav?.isLogin) {
    return { mid: 0, name: '', face: '', isLogin: false }
  }
  return {
    mid: nav.mid,
    name: nav.uname,
    face: nav.face,
    isLogin: true,
    level: nav.level_info?.current_level,
    vip: Boolean(nav.vipType),
  }
}

/** passport 登录接口专用域名 */
const PASSPORT_BASE = 'https://passport.bilibili.com'

/** 生成扫码登录二维码 */
export async function getLoginQrcode(): Promise<LoginQrcode> {
  const res = await bilibiliRawRequest(`${PASSPORT_BASE}/x/passport-login/web/qrcode/generate`, {
    useAppUa: false,
  })
  const data = (await res.json()) as {
    code: number
    data: { url: string; qrcode_key: string }
  }
  if (data.code !== 0) throw new BilibiliApiError('获取二维码失败', data.code)
  return { url: data.data.url, qrcodeKey: data.data.qrcode_key }
}

/** 从 Response 中提取所有 Set-Cookie（兼容 getSetCookie 与合并字符串两种实现） */
function extractSetCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] }
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie()
  }
  const raw = headers.get('set-cookie') ?? ''
  return raw ? splitSetCookie(raw) : []
}

/** 拆分合并在一起的 set-cookie 字符串（按 ", 字段名=" 边界切分） */
function splitSetCookie(raw: string): string[] {
  return raw.split(/,(?=[^;,]*?=[^;,]*?)(?=\s*[^;,=]+\s*=)/).map((s) => s.trim())
}

/**
 * 检测极验配置是否可用（借鉴 PiliPlus 的 isGeetestConfigUnavailable）
 * 极验服务偶发返回空配置，此时滑块永远出不来，提前检测可给出明确提示
 */
export async function checkGeetestAvailable(gt: string): Promise<boolean> {
  if (!gt) return false
  try {
    const res = await bilibiliRawRequest(`https://api.geetest.com/gettype.php?gt=${encodeURIComponent(gt)}`, {
      timeoutMs: 8000,
    })
    const text = await res.text()
    if (!text) return true
    // 仅当明确返回错误时判定不可用；网络/CORS 等无法判断时放行，避免误伤正常滑块
    return !/"status"\s*:\s*"(error|fail)"/i.test(text)
  } catch {
    return true
  }
}

/** 获取 Web 登录 RSA 公钥（密码登录第一步） */
export async function getWebLoginKey(): Promise<WebLoginKey> {
  const res = await bilibiliRawRequest(`${PASSPORT_BASE}/x/passport-login/web/key`, {
    params: { source: 'main_web' },
  })
  const data = (await res.json()) as {
    code: number
    message: string
    data?: { hash: string; key: string }
  }
  if (data.code !== 0 || !data.data?.key || !data.data?.hash) {
    throw new BilibiliApiError(data.message || '获取加密公钥失败', data.code)
  }
  return { hash: data.data.hash, key: data.data.key }
}

/** 获取短信登录所需的极验验证码配置 */
export async function getSmsCaptcha(): Promise<SmsCaptcha> {
  const res = await bilibiliRawRequest(`${PASSPORT_BASE}/x/passport-login/captcha`, {
    params: { source: 'main_web' },
  })
  const data = (await res.json()) as {
    code: number
    message: string
    data?: {
      type: string
      token: string
      geetest?: { gt: string; challenge: string }
    }
  }
  if (data.code !== 0 || !data.data) {
    throw new BilibiliApiError(data.message || '获取验证码配置失败', data.code)
  }
  return {
    token: data.data.token,
    gt: data.data.geetest?.gt ?? '',
    challenge: data.data.geetest?.challenge ?? '',
    type: data.data.type,
  }
}

/**
 * 发送短信验证码（需先通过极验校验）
 * 返回 captcha_key：B 站用它关联「本次发送的验证码」与「提交登录」两步，
 * 登录接口若缺少该字段会直接返回 -400「请求错误」。
 */
export async function sendSmsCode(
  tel: string,
  captcha: SmsCaptcha,
  geetest: GeetestValidate,
): Promise<string> {
  const body = new URLSearchParams({
    tel,
    cid: '86',
    source: 'main_web',
    token: captcha.token,
    challenge: geetest.challenge,
    validate: geetest.validate,
    seccode: geetest.seccode,
  })
  const res = await bilibiliRawRequest(`${PASSPORT_BASE}/x/passport-login/web/sms/send`, {
    method: 'POST',
    body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  })
  const data = (await res.json()) as {
    code: number
    message: string
    data?: { captcha_key?: string } | null
  }
  if (data.code !== 0) throw new BilibiliApiError(data.message || '发送验证码失败', data.code)
  const captchaKey = data.data?.captcha_key ?? ''
  if (!captchaKey) {
    throw new BilibiliApiError('短信已发送但未返回登录凭证，请重新获取验证码', data.code)
  }
  return captchaKey
}

/** 短信验证码登录（必须携带发送短信时得到的 captcha_key） */
export async function loginWithSms(
  tel: string,
  code: string,
  captchaKey: string,
): Promise<UserInfo> {
  if (!captchaKey) {
    throw new BilibiliApiError('登录凭证缺失，请重新获取短信验证码')
  }
  const body = new URLSearchParams({
    tel,
    code,
    cid: '86',
    source: 'main_web',
    captcha_key: captchaKey,
  })
  const res = await bilibiliRawRequest(`${PASSPORT_BASE}/x/passport-login/web/login/sms`, {
    method: 'POST',
    body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  })
  const data = (await res.json()) as { code: number; message: string }
  if (data.code !== 0) throw new BilibiliApiError(data.message || '短信登录失败', data.code)

  const merged: Record<string, string> = { ...localStore.getCookie() }
  for (const line of extractSetCookies(res)) {
    Object.assign(merged, parseCookie(line.split(';')[0]))
  }
  localStore.setCookie(merged)

  const info = await getUserInfo()
  if (!info.isLogin) {
    localStore.clearCookie()
    throw new BilibiliApiError('登录未生效，请重试')
  }
  localStore.set('userInfo', info)
  return info
}

/** 用 B 站下发的 RSA 公钥加密「盐 + 密码」 */
function rsaEncrypt(publicKey: string, plain: string): string {
  return publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(plain, 'utf8'),
  ).toString('base64')
}

/**
 * Web 密码登录（借鉴 PiliPlus 的 RSA 加盐流程）
 * 前端拿到 hash + publicKey 后加密密码，再连同极验结果提交
 */
export async function loginWithPassword(
  username: string,
  password: string,
  key: WebLoginKey,
  captcha: SmsCaptcha,
  geetest: GeetestValidate,
): Promise<UserInfo> {
  const encrypted = rsaEncrypt(key.key, key.hash + password)
  const body = new URLSearchParams({
    username,
    password: encrypted,
    keep: '0',
    token: captcha.token,
    challenge: geetest.challenge,
    validate: geetest.validate,
    seccode: geetest.seccode,
    source: 'main_web',
  })
  const res = await bilibiliRawRequest(`${PASSPORT_BASE}/x/passport-login/web/login`, {
    method: 'POST',
    body: body.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  })
  const data = (await res.json()) as {
    code: number
    message: string
    data?: { status?: boolean; url?: string }
  }
  if (data.code !== 0 || data.data?.status === false) {
    // 带 url 说明被风控拦截，需要去安全中心做手机验证，密码登录走不通
    if (data.data?.url) {
      throw new BilibiliApiError('账号触发安全验证，请改用扫码或短信登录', data.code)
    }
    throw new BilibiliApiError(data.message || '密码登录失败', data.code)
  }

  const merged: Record<string, string> = { ...localStore.getCookie() }
  for (const line of extractSetCookies(res)) {
    Object.assign(merged, parseCookie(line.split(';')[0]))
  }
  localStore.setCookie(merged)

  const info = await getUserInfo()
  if (!info.isLogin) {
    localStore.clearCookie()
    throw new BilibiliApiError('登录未生效，请重试')
  }
  localStore.set('userInfo', info)
  return info
}

/** 轮询扫码登录状态 */
export async function pollLoginQrcode(
  qrcodeKey: string,
): Promise<{ status: 'pending' | 'success' | 'expired' | 'scanned'; userInfo?: UserInfo }> {
  const res = await bilibiliRawRequest(`${PASSPORT_BASE}/x/passport-login/web/qrcode/poll`, {
    params: { qrcode_key: qrcodeKey },
    useAppUa: false,
  })
  const data = (await res.json()) as {
    code: number
    data: {
      url: string
      timestamp: number
      message: string
      refresh_token: string
      /** 真正的登录状态码：0成功 / 86101未扫码 / 86090已扫未确认 / 86038过期 */
      code: number
    }
  }
  // 顶层 code 恒为 0，实际登录状态在 data.code
  const loginCode = data.data?.code ?? data.code
  const statusMap: Record<number, 'pending' | 'success' | 'expired' | 'scanned'> = {
    0: 'success',
    86038: 'expired',
    86039: 'pending',
    86101: 'pending',
    86090: 'scanned',
  }
  const status = statusMap[loginCode] ?? 'pending'
  if (status === 'success') {
    // 合并已有 Cookie 与新下发的 Set-Cookie
    const merged: Record<string, string> = { ...localStore.getCookie() }
    for (const line of extractSetCookies(res)) {
      Object.assign(merged, parseCookie(line.split(';')[0]))
    }
    localStore.setCookie(merged)
    const userInfo = await getUserInfo()
    if (userInfo.isLogin) {
      localStore.set('userInfo', userInfo)
      return { status, userInfo }
    }
    // 若 nav 未识别登录态，返回成功让前端提示重试
    return { status: 'pending' }
  }
  return { status }
}

/** 手动设置 Cookie 登录 */
export async function loginWithCookie(cookieString: string): Promise<UserInfo> {
  const cookie = parseCookie(cookieString)
  if (!cookie.SESSDATA) throw new BilibiliApiError('Cookie 中缺少 SESSDATA')
  localStore.setCookie(cookie)
  const info = await getUserInfo()
  if (!info.isLogin) {
    localStore.clearCookie()
    throw new BilibiliApiError('Cookie 无效或已过期')
  }
  localStore.set('userInfo', info)
  return info
}

/** 退出登录：先通知 B 站使凭证失效，再清理本地 Cookie */
export async function logout(): Promise<void> {
  const csrf = localStore.getCookie().bili_jct
  try {
    if (csrf) {
      await bilibiliRawRequest(`${PASSPORT_BASE}/login/exit/v2`, {
        method: 'POST',
        body: new URLSearchParams({ csrf }).toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })
    }
  } catch {
    // 接口失败也要保证本地凭证被清理
  }
  localStore.clearCookie()
}

/**
 * 获取当前登录态：每次主动向 B 站校验，避免本地缓存掩盖已过期凭证。
 * 网络异常时回退到缓存，保证离线启动不会误判为未登录。
 */
export async function getLoginStatus(): Promise<UserInfo> {
  try {
    const info = await getUserInfo()
    if (!info.isLogin) localStore.clearCookie()
    else localStore.set('userInfo', info)
    return info
  } catch {
    const cached = localStore.get('userInfo')
    if (cached?.isLogin && localStore.getCookieString()) return cached
    return { mid: 0, name: '', face: '', isLogin: false }
  }
}

/** 获取评论 */
export async function getComments(oid: number, pn = 1): Promise<any> {
  return bilibiliRequest('/x/v2/reply/main', {
    type: 1,
    oid,
    mode: 3,
    next: pn,
    ps: 20,
  })
}

/** 收藏/取消收藏视频 */
export async function favoriteVideo(favoriteId: number, bvid: string, add: boolean): Promise<void> {
  const res = await bilibiliRequest<{ aid: number }>('/x/web-interface/view', { bvid })
  const payload = {
    rid: String(res.aid),
    type: '2',
    add_media_ids: add ? String(favoriteId) : '',
    del_media_ids: add ? '' : String(favoriteId),
  }
  await bilibiliRequest('/x/v3/fav/resource/deal', {}, {
    method: 'POST',
    body: new URLSearchParams(payload).toString(),
  })
}

/** CDN 测速：返回各节点延迟 */
export async function testCdnNodes(): Promise<{ node: string; latency: number }[]> {
  const nodes = [
    'upos-sz-mirrorali.bilivideo.com',
    'upos-sz-mirrorcos.bilivideo.com',
    'upos-sz-mirrorhw.bilivideo.com',
    'upos-sz-mirror08c.bilivideo.com',
  ]
  const results = await Promise.all(
    nodes.map(async (node) => {
      const start = Date.now()
      try {
        await httpFetch(`https://${node}/`, { method: 'HEAD', signal: AbortSignal.timeout(3000) })
      } catch {
        // 超时或失败也记录耗时
      }
      return { node, latency: Date.now() - start }
    }),
  )
  return results.sort((a, b) => a.latency - b.latency)
}

/**
 * 解析链接为 BV 号（支持 b23.tv 短链、BV/AV 号、完整链接）
 * 兼容前端搜索框与歌单导入两处调用
 */
export async function resolveVideoLink(input: string): Promise<string | null> {
  const resolved = await resolveImportLink(input)
  return resolved?.type === 'video' ? resolved.bvid ?? null : null
}

/** 结构化链接解析结果 */
export interface ResolvedLink {
  type: 'video' | 'favorite' | 'collection'
  /** 视频 BV 号 */
  bvid?: string
  /** 收藏夹 id（media_id / fid） */
  favoriteId?: number
  /** 合集 id（season_id） */
  collectionId?: number
  /** 标题（若链接中携带） */
  title?: string
}

/**
 * 智能解析 B 站链接：
 * - BV / av 号 / 完整视频链接
 * - b23.tv 短链（跟随跳转）
 * - 收藏夹链接：/medialist/detail/ml{id} 或 ?fid={id}
 * - 合集链接：/medialist/play/{mid}?business=space_collection&season_id={id}
 */
export async function resolveImportLink(input: string): Promise<ResolvedLink | null> {
  let trimmed = input.trim()
  if (!trimmed) return null

  // b23.tv 短链：跟随重定向拿到最终 URL
  const b23Match = trimmed.match(/https?:\/\/b23\.tv\/[A-Za-z0-9]+/i)
  if (b23Match) {
    try {
      const res = await httpFetch(b23Match[0], { redirect: 'follow' })
      trimmed = res.url || trimmed
    } catch {
      // 跳转失败则继续用原串尝试正则提取
    }
  }

  // 收藏夹链接：ml 号或 fid 参数
  const mlMatch = trimmed.match(/medialist\/detail\/ml(\d+)/i)
  if (mlMatch) return { type: 'favorite', favoriteId: Number(mlMatch[1]) }
  const fidMatch = trimmed.match(/[?&]fid=(\d+)/i)
  if (fidMatch) return { type: 'favorite', favoriteId: Number(fidMatch[1]) }

  // 合集链接：season_id 参数
  const seasonMatch = trimmed.match(/[?&]season_id=(\d+)/i)
  if (seasonMatch) return { type: 'collection', collectionId: Number(seasonMatch[1]) }
  // /cheese/ 或 space collection 直接带 id 的路径
  const cheeseMatch = trimmed.match(/\/cheese\/(\d+)/i)
  if (cheeseMatch) return { type: 'collection', collectionId: Number(cheeseMatch[1]) }

  // 视频链接
  const bvMatch = trimmed.match(/BV[0-9A-Za-z]{10}/)
  if (bvMatch) return { type: 'video', bvid: bvMatch[0] }
  const avMatch = trimmed.match(/(?:^|\/|\?)av(\d+)/i)
  if (avMatch) return { type: 'video', bvid: `av${avMatch[1]}` }

  return null
}
