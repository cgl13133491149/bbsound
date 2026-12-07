/**
 * @file global.d.ts
 * @description 渲染进程全局类型声明：扩展 Window 的 electronAPI 与极验 SDK 接口及结果类型。
 * @dependencies ./preload（ElectronAPI 类型）
 * @usedBy 全项目 TypeScript 类型检查（Window / Geetest 系列全局类型）
 * @note GeetestResult / GeetestInstance / GeetestConfig 供 LoginModal 使用；末尾 export {} 使本文件成为模块。
 */
import type { ElectronAPI } from './preload'

declare global {
  /** 极验 v3 前端 SDK 返回的校验结果 */
  interface GeetestResult {
    geetest_challenge: string
    geetest_validate: string
    geetest_seccode: string
  }

  interface GeetestInstance {
    appendTo: (element: HTMLElement | string) => void
    /** bind 模式下必须调用，验证码面板才会显示 */
    verify: () => void
    onReady: (callback: () => void) => void
    onSuccess: (callback: () => void) => void
    onError: (callback: (error: unknown) => void) => void
    getValidate: () => GeetestResult
    destroy: () => void
  }

  interface GeetestConfig {
    gt: string
    challenge: string
    protocol?: string
    https?: boolean
    offline?: boolean
    new_captcha?: boolean
    product?: string
    width?: string
    lang?: string
  }

  interface Window {
    electronAPI: ElectronAPI
    initGeetest?: (
      config: GeetestConfig,
      callback: (instance: GeetestInstance) => void,
    ) => void
  }
}

export {}
