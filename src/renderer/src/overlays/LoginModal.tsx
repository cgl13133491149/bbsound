/**
 * @file LoginModal.tsx
 * @description B 站登录弹窗：支持扫码、短信、密码（RSA + 极验）与 Cookie 四种登录方式。
 * @dependencies react, qrcode.react, lucide-react, ../../../bridge/ipcClient（biliApi / toFriendlyError）, ../store（useAppStore）, ../../../bridge/types（SmsCaptcha）, window.initGeetest（极验 SDK）
 * @usedBy App.tsx（Sidebar 用户区点击登录触发渲染）
 * @note 短信与密码登录共用 runGeetest，bind 模式须在 onReady 后显式 verify() 才弹出面板；短信 captcha_key 必须原样回传，否则 B 站返回 -400。
 */
import { useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { X, QrCode, Cookie, Smartphone, KeyRound, Loader2, CheckCircle2 } from 'lucide-react'
import { biliApi, toFriendlyError } from '../../../bridge/ipcClient'
import { useAppStore } from '../store'
import type { SmsCaptcha } from '../../../bridge/types'

interface LoginModalProps {
  onClose: () => void
}

const GEETEST_SDK = 'https://static.geetest.com/static/tools/gt.js'

/** 登录场景专用错误文案：把通用的 -400 翻译成用户能照做的提示 */
function loginErrorText(error: unknown): string {
  const text = toFriendlyError(error)
  if (/请求被 B 站拒绝/.test(text)) return '登录参数有误，请重新获取验证码后再试'
  return text
}

export function LoginModal({ onClose }: LoginModalProps) {
  const [mode, setMode] = useState<'qrcode' | 'sms' | 'password' | 'cookie'>('qrcode')
  const [qrUrl, setQrUrl] = useState('')
  const [status, setStatus] = useState('')
  const [cookie, setCookie] = useState('')
  const [loading, setLoading] = useState(false)
  const { setUser, showToast } = useAppStore()
  const pollTimer = useRef<number>()

  // 短信登录状态
  const [phone, setPhone] = useState('')
  const [smsCode, setSmsCode] = useState('')
  const [countdown, setCountdown] = useState(0)
  const [captcha, setCaptcha] = useState<SmsCaptcha | null>(null)
  const [captchaLoading, setCaptchaLoading] = useState(false)
  const [smsError, setSmsError] = useState('')
  /**
   * 发送短信接口返回的 captcha_key，提交登录时必须原样带回，
   * 否则 B 站 /login/sms 会直接返回 -400「请求错误」。
   */
  const [captchaKey, setCaptchaKey] = useState('')

  // 密码登录状态（借鉴 PiliPlus：用户名/密码 + RSA 加盐 + 极验）
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [passwordError, setPasswordError] = useState('')

  const captchaRef = useRef<HTMLDivElement>(null)
  const geetestRef = useRef<GeetestInstance | null>(null)

  // 扫码登录
  useEffect(() => {
    if (mode !== 'qrcode') return
    biliApi.loginQrcode()
      .then((res) => {
        setQrUrl(res.url)
        setStatus('请使用 B 站 App 扫码登录')
        startPolling(res.qrcodeKey)
      })
      .catch((error) => setStatus(loginErrorText(error)))
    return () => window.clearInterval(pollTimer.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  const startPolling = (key: string) => {
    window.clearInterval(pollTimer.current)
    pollTimer.current = window.setInterval(async () => {
      try {
        const res = await biliApi.pollQrcode(key)
        if (res.status === 'success' && res.userInfo) {
          setUser(res.userInfo)
          setStatus('登录成功！')
          window.clearInterval(pollTimer.current)
          showToast('登录成功', 'success')
          setTimeout(onClose, 800)
        } else if (res.status === 'expired') {
          setStatus('二维码已过期，请刷新')
          window.clearInterval(pollTimer.current)
        } else if (res.status === 'scanned') {
          setStatus('已扫码，请在 App 中确认')
        }
      } catch {
        // 轮询失败不中断
      }
    }, 1500)
  }

  // 极验 SDK 按需加载（短信与密码登录共用）
  useEffect(() => {
    if ((mode !== 'sms' && mode !== 'password') || window.initGeetest) return
    const script = document.createElement('script')
    script.src = GEETEST_SDK
    script.async = true
    script.onerror = () => {
      setSmsError('验证组件加载失败，请检查网络后重试')
      setPasswordError('验证组件加载失败，请检查网络后重试')
    }
    document.head.appendChild(script)
  }, [mode])

  // 清理极验实例
  useEffect(() => () => {
    window.clearInterval(pollTimer.current)
    geetestRef.current?.destroy()
  }, [])

  // 发送验证码后倒计时
  useEffect(() => {
    if (countdown <= 0) return
    const timer = window.setTimeout(() => setCountdown(countdown - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [countdown])

  const validPhone = /^1\d{10}$/.test(phone)

  /**
   * 拉取极验配置并渲染滑块，通过后执行 onVerified。
   * 短信登录与密码登录共用这一套流程，避免各自维护一份极验状态。
   */
  const runGeetest = async (
    onVerified: (captcha: SmsCaptcha, result: GeetestResult) => Promise<void>,
    setError: (message: string) => void,
    isRetry = false,
  ) => {
    setError('')
    setCaptchaLoading(true)
    try {
      // 等待 SDK 就绪
      for (let i = 0; i < 60 && !window.initGeetest; i++) {
        await new Promise((resolve) => window.setTimeout(resolve, 100))
      }
      if (!window.initGeetest) throw new Error('验证组件加载失败，请检查网络')

      const cfg = await biliApi.smsCaptcha()
      setCaptcha(cfg)

      // 借鉴 PiliPlus：极验配置异常时明确提示，别让用户对着空白滑块发呆
      const available = await biliApi.checkGeetest(cfg.gt).catch(() => true)
      if (!available) {
        throw new Error('验证服务暂时不可用，请稍后重试或使用扫码登录')
      }

      geetestRef.current?.destroy()
      geetestRef.current = null
      const container = captchaRef.current
      if (!container) throw new Error('验证容器未就绪')
      container.innerHTML = ''

      window.initGeetest(
        {
          gt: cfg.gt,
          challenge: cfg.challenge,
          // file:// 页面下极验默认会把 //api.geetest.com 解析为 file://，必须显式指定 https
          protocol: 'https://',
          https: true,
          offline: false,
          new_captcha: true,
          product: 'bind',
          width: '100%',
        },
        (instance) => {
          geetestRef.current = instance
          instance.appendTo(container)
          // 关键：bind 模式下 appendTo 只登记容器，验证码面板仍是隐藏的，
          // 必须在 ready 后显式 verify() 才会弹出（与 PiliPlus 的 onReady(verify) 一致）
          let popped = false
          const popCaptcha = () => {
            if (popped) return
            popped = true
            try { instance.verify() } catch { /* 实例已销毁则忽略 */ }
          }
          instance.onSuccess(() => {
            const result = instance.getValidate()
            onVerified(cfg, result)
              .then(() => {
                setError('')
                instance.destroy()
                container.innerHTML = ''
              })
              .catch((error: unknown) => {
                setError(loginErrorText(error))
                instance.destroy()
                container.innerHTML = ''
                // 极验配置通常一次性有效，失败后重新拉取（最多重试一次）
                if (!isRetry) void runGeetest(onVerified, setError, true)
              })
          })
          instance.onError(() => setError('验证失败，请重新点击按钮重试'))
          // 事件绑定完成后再弹出验证码，避免 onReady 同步触发时漏掉 onSuccess
          instance.onReady(popCaptcha)
          // 兜底：个别情况下 onReady 晚于回调注册，避免用户对着空白等待
          window.setTimeout(popCaptcha, 1500)
        },
      )
    } catch (error) {
      setError(loginErrorText(error))
    } finally {
      setCaptchaLoading(false)
    }
  }

  /** 获取短信验证码：滑块通过后自动发送 */
  const requestSmsCode = () => {
    if (!validPhone || countdown > 0 || captchaLoading) return
    void runGeetest(
      async (cfg, result) => {
        const key = await biliApi.sendSmsCode(phone, cfg, {
          challenge: result.geetest_challenge,
          validate: result.geetest_validate,
          seccode: result.geetest_seccode,
        })
        setCaptchaKey(key)
        setCountdown(60)
        showToast('验证码已发送，请注意查收', 'success')
      },
      setSmsError,
    )
  }

  const submitSms = async () => {
    setSmsError('')
    if (!validPhone) return setSmsError('请输入正确的 11 位手机号')
    if (!/^\d{6}$/.test(smsCode)) return setSmsError('请输入 6 位短信验证码')
    if (!captchaKey) return setSmsError('请先完成人机验证并获取短信验证码')
    setLoading(true)
    try {
      const info = await biliApi.loginWithSms(phone, smsCode, captchaKey)
      setUser(info)
      showToast('登录成功', 'success')
      onClose()
    } catch (error) {
      const text = loginErrorText(error)
      setSmsError(text)
      // 验证码可能已失效（过期 / 已使用 / 手机号变更），要求重新获取
      if (/验证码|凭证/.test(text)) setCaptchaKey('')
    } finally {
      setLoading(false)
    }
  }

  /** 密码登录：先完成极验，再提交 RSA 加密后的密码 */
  const submitPassword = () => {
    setPasswordError('')
    if (!username.trim()) return setPasswordError('请输入账号（手机号 / 邮箱 / 用户名）')
    if (!password) return setPasswordError('请输入密码')
    void runGeetest(
      async (cfg, result) => {
        const key = await biliApi.webLoginKey()
        const info = await biliApi.loginWithPassword(
          username.trim(),
          password,
          key,
          cfg,
          {
            challenge: result.geetest_challenge,
            validate: result.geetest_validate,
            seccode: result.geetest_seccode,
          },
        )
        setUser(info)
        showToast('登录成功', 'success')
        onClose()
      },
      setPasswordError,
    )
  }

  const submitCookie = async () => {
    if (!cookie.trim()) return
    setLoading(true)
    try {
      const info = await biliApi.loginWithCookie(cookie.trim())
      setUser(info)
      showToast('登录成功', 'success')
      onClose()
    } catch (error) {
      showToast(loginErrorText(error), 'error')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <h2>登录 B 站</h2>
          <button className="btn ghost small" onClick={onClose}><X size={16} /></button>
        </div>
        <p className="desc">登录后可访问收藏夹、稍后再看、关注投稿等内容。凭据仅保存在本地。</p>

        <div className="tabs">
          <button className={`tab tab-stack ${mode === 'qrcode' ? 'active' : ''}`} onClick={() => setMode('qrcode')}>
            <QrCode size={15} />
            扫码登录
          </button>
          <button className={`tab tab-stack ${mode === 'sms' ? 'active' : ''}`} onClick={() => setMode('sms')}>
            <Smartphone size={15} />
            手机登录
          </button>
          <button className={`tab tab-stack ${mode === 'password' ? 'active' : ''}`} onClick={() => setMode('password')}>
            <KeyRound size={15}  />
            密码登录
          </button>
          <button className={`tab tab-stack ${mode === 'cookie' ? 'active' : ''}`} onClick={() => setMode('cookie')}>
            <Cookie size={15}  />
            Cookie
          </button>
        </div>

        {mode === 'qrcode' ? (
          <div style={{ textAlign: 'center' }}>
            {qrUrl ? (
              <div className="qrcode" style={{ background: '#fff', padding: 12, borderRadius: 10 }}>
                <QRCodeSVG value={qrUrl} size={176} level="M" fgColor="#000000" bgColor="#ffffff" />
              </div>
            ) : (
              <div className="spinner" />
            )}
            <p style={{ fontSize: 13, color: status.includes('成功') ? 'var(--success)' : 'var(--text-secondary)' }}>
              {status.includes('成功') && <CheckCircle2 size={15} style={{ verticalAlign: -3, marginRight: 5 }} />}
              {status || '正在获取二维码…'}
            </p>
            <button className="btn ghost small" style={{ marginTop: 12 }} onClick={() => {
              biliApi.loginQrcode().then((res) => {
                setQrUrl(res.url)
                startPolling(res.qrcodeKey)
              })
            }}>刷新二维码</button>
          </div>
        ) : mode === 'sms' ? (
          <div>
            <div className="field">
              <label>手机号</label>
              <input
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value.replace(/\D/g, '').slice(0, 11))
                  // 手机号变更后旧凭证失效，必须重新走一次验证；同时放开倒计时方便立即重发
                  setCaptchaKey('')
                  setCountdown(0)
                }}
                placeholder="请输入 11 位手机号"
                inputMode="numeric"
              />
            </div>
            <div className="field">
              <label>短信验证码</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  value={smsCode}
                  onChange={(e) => setSmsCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="6 位验证码"
                  inputMode="numeric"
                />
                <button
                  className="btn ghost"
                  onClick={requestSmsCode}
                  disabled={!validPhone || countdown > 0 || captchaLoading}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  {captchaLoading ? <Loader2 size={15} className="spin" /> : countdown > 0 ? `${countdown}s` : '获取验证码'}
                </button>
              </div>
            </div>
            <div ref={captchaRef} style={{ minHeight: captcha ? 46 : 0, margin: '4px 0 8px' }} />
            {smsError && (
              <p style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 10 }}>{smsError}</p>
            )}
            <div className="modal-actions">
              <button className="btn ghost" onClick={onClose}>取消</button>
              <button className="btn primary" onClick={submitSms} disabled={loading}>
                {loading ? <Loader2 size={15} className="spin" /> : '登录'}
              </button>
            </div>
            <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 10 }}>
              点击「获取验证码」后需完成人机验证（滑块 / 点选），验证码仅用于本次登录。
            </p>
          </div>
        ) : mode === 'password' ? (
          <div>
            <div className="field">
              <label>账号</label>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="手机号 / 邮箱 / 用户名"
                autoComplete="username"
              />
            </div>
            <div className="field">
              <label>密码</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="请输入密码"
                autoComplete="current-password"
                onKeyDown={(e) => { if (e.key === 'Enter') submitPassword() }}
              />
            </div>
            <div ref={captchaRef} style={{ minHeight: captcha ? 46 : 0, margin: '4px 0 8px' }} />
            {passwordError && (
              <p style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 10 }}>{passwordError}</p>
            )}
            <div className="modal-actions">
              <button className="btn ghost" onClick={onClose}>取消</button>
              <button className="btn primary" onClick={submitPassword} disabled={captchaLoading}>
                {captchaLoading ? <Loader2 size={15} className="spin" /> : '验证并登录'}
              </button>
            </div>
            <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 10 }}>
              密码经 B 站下发的公钥加密后传输，本地不保存密码；需先完成人机验证。
            </p>
          </div>
        ) : (
          <div>
            <div className="field">
              <label>粘贴完整 Cookie（需包含 SESSDATA 和 bili_jct）</label>
              <textarea
                value={cookie}
                onChange={(e) => setCookie(e.target.value)}
                placeholder="SESSDATA=xxxxx; bili_jct=xxxxx; DedeUserID=xxxxx; ..."
              />
            </div>
            <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 12 }}>
              在浏览器登录 B 站后，按 F12 → Network → 任意 api.bilibili.com 请求 → 复制请求头中的 Cookie。
            </p>
            <div className="modal-actions">
              <button className="btn ghost" onClick={onClose}>取消</button>
              <button className="btn primary" onClick={submitCookie} disabled={loading}>
                {loading ? <Loader2 size={15} className="spin" /> : '登录'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
