/**
 * @file Dialog.tsx
 * @description 应用内通用弹窗：PromptDialog（文本输入，替代 window.prompt）与 ConfirmDialog（确认操作，替代 window.confirm）。
 * @dependencies react, lucide-react
 * @usedBy App.tsx（退出登录确认）、LibraryView.tsx（歌单命名 / 删除确认）、ProfileView.tsx（确认弹窗）
 * @note Electron 下原生 prompt / confirm 不可用；Esc 取消、Enter 确认由 window keydown 监听实现。
 */
import { useEffect, useState } from 'react'
import { X } from 'lucide-react'

/** 应用内输入弹窗（替代 window.prompt，Electron 中 prompt 不可用） */
export function PromptDialog({
  title,
  label,
  initialValue = '',
  confirmText = '确定',
  onConfirm,
  onCancel,
}: {
  title: string
  label?: string
  initialValue?: string
  confirmText?: string
  onConfirm: (value: string) => void
  onCancel: () => void
}) {
  const [value, setValue] = useState(initialValue)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
      if (e.key === 'Enter') onConfirm(value.trim())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [value, onCancel, onConfirm])

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 400 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h2 style={{ fontSize: 18 }}>{title}</h2>
          <button className="btn ghost small" onClick={onCancel}><X size={16} /></button>
        </div>
        {label && <p className="desc">{label}</p>}
        <input
          type="text"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onConfirm(value.trim())
          }}
          placeholder="输入名称"
          style={{ width: '100%' }}
        />
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel}>取消</button>
          <button className="btn primary" onClick={() => onConfirm(value.trim())} disabled={!value.trim()}>
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 应用内确认弹窗（替代 window.confirm） */
export function ConfirmDialog({
  title,
  message,
  confirmText = '确定',
  danger = false,
  onConfirm,
  onCancel,
}: {
  title: string
  message: string
  confirmText?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 380 }}>
        <h2 style={{ fontSize: 18, marginBottom: 10 }}>{title}</h2>
        <p style={{ color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.6 }}>{message}</p>
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel}>取消</button>
          <button className={`btn ${danger ? 'danger' : 'primary'}`} onClick={onConfirm}>{confirmText}</button>
        </div>
      </div>
    </div>
  )
}
