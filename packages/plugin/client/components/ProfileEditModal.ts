/**
 * 点击头像打开的资料修改页（修改头像图标、头像框样式与名称）
 */

import React, { type ChangeEvent, type FormEvent } from 'react'
import { PRESET_AVATARS, type DotProfile } from '@dshbot/protocol'

const h = React.createElement

export type AvatarFrameId = 'default' | 'ring' | 'glow' | 'gradient' | 'dashed'

export interface AvatarFrameOption {
  id: AvatarFrameId
  label: string
}

export const AVATAR_FRAMES: AvatarFrameOption[] = [
  { id: 'default', label: '极简细框' },
  { id: 'ring', label: '双环轮廓' },
  { id: 'glow', label: '蓝紫微光' },
  { id: 'gradient', label: '渐变光环' },
  { id: 'dashed', label: '虚线描边' },
]

const AVATAR_LABELS: Record<string, string> = {
  dot: '三点',
  spark: '星火',
  orbit: '轨道',
  wave: '波纹',
  leaf: '叶片',
}

export function renderPresetAvatarIcon(avatar: string | undefined, size = 26): unknown {
  const key = avatar && (PRESET_AVATARS as readonly string[]).includes(avatar) ? avatar : 'dot'
  if (key === 'spark') {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
      h('path', { d: 'M12 3l2.2 6.2L20.5 12l-6.3 2.8L12 21l-2.2-6.2L3.5 12l6.3-2.8z' }))
  }
  if (key === 'orbit') {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
      h('circle', { cx: 12, cy: 12, r: 3.2, fill: 'currentColor', stroke: 'none' }),
      h('ellipse', { cx: 12, cy: 12, rx: 9, ry: 4, transform: 'rotate(-28 12 12)' }),
      h('ellipse', { cx: 12, cy: 12, rx: 9, ry: 4, transform: 'rotate(28 12 12)' }))
  }
  if (key === 'wave') {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
      h('path', { d: 'M3 12c2.2-3.5 4.3-3.5 6.5 0s4.3 3.5 6.5 0 3.5-2.5 5 0' }),
      h('path', { d: 'M3 17c2.2-2.5 4.3-2.5 6.5 0s4.3 2.5 6.5 0 3.5-1.8 5 0', opacity: 0.55 }))
  }
  if (key === 'leaf') {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
      h('path', { d: 'M19 5c-7 0-12 4-12 11 0 1 .2 2 .5 3 1 .3 2 .5 3 .5 7 0 11-5 11-12 0-.8-.2-1.7-.5-2.5z' }),
      h('path', { d: 'M6 18c3-3 7-6 11-8' }))
  }
  return h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
    h('circle', { cx: 3.2, cy: 8, r: 1.7, fill: 'currentColor' }),
    h('circle', { cx: 8, cy: 8, r: 1.7, fill: 'currentColor' }),
    h('circle', { cx: 12.8, cy: 8, r: 1.7, fill: 'currentColor' }))
}

export interface ProfileEditModalProps {
  dot: Pick<DotProfile, 'id' | 'name'> & Partial<DotProfile>
  avatarFrame: AvatarFrameId
  onSave: (patch: { name: string; avatar: string; avatarFrame: AvatarFrameId }) => Promise<void>
  onClose: () => void
}

export function ProfileEditModal({ dot, avatarFrame, onSave, onClose }: ProfileEditModalProps): unknown {
  const [name, setName] = React.useState(dot.name || 'Dot')
  const [avatar, setAvatar] = React.useState(dot.avatar || 'dot')
  const [frame, setFrame] = React.useState<AvatarFrameId>(avatarFrame || 'default')
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState('')
  const inputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    inputRef.current?.focus()
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const submit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault()
    const cleanName = name.trim()
    if (!cleanName) {
      setError('名称不能为空')
      return
    }
    setSaving(true)
    setError('')
    try {
      await onSave({ name: cleanName, avatar, avatarFrame: frame })
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return h('div', {
    className: 'v4-profile-backdrop',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '修改头像与名称',
    onClick: (e: MouseEvent) => { if (e.target === e.currentTarget) onClose() },
  },
    h('div', { className: 'v4-profile-floating-card' },
      // 顶部头像与名称预览（点击可关闭）
      h('div', { className: 'v4-hero-header' },
        h('button', {
          type: 'button',
          className: `v4-hero-avatar is-clickable is-frame-${frame}`,
          title: '点击关闭',
          'aria-label': '关闭修改页',
          onClick: onClose,
        }, renderPresetAvatarIcon(avatar, 28)),
        h('div', { className: 'v4-hero-name' }, name.trim() || 'Dot')),

      h('div', { className: 'v4-profile-sheet' },
        h('form', { className: 'v4-profile-form', onSubmit: submit },
          h('label', { className: 'v4-field' },
            h('span', { className: 'v4-field-label' }, '名称'),
            h('input', {
              ref: inputRef,
              className: 'v4-profile-input',
              value: name,
              maxLength: 40,
              placeholder: '输入助手名称',
              onChange: (e: ChangeEvent<HTMLInputElement>) => setName(e.target.value),
            })),

          h('div', { className: 'v4-field' },
            h('span', { className: 'v4-field-label' }, '头像框'),
            h('div', { className: 'v4-option-grid' },
              AVATAR_FRAMES.map((opt) => h('button', {
                key: opt.id,
                type: 'button',
                className: `v4-option-chip${frame === opt.id ? ' is-selected' : ''}`,
                onClick: () => setFrame(opt.id),
              },
                h('span', { className: `v4-mini-avatar is-frame-${opt.id}` }),
                h('span', null, opt.label))))),

          h('div', { className: 'v4-field' },
            h('span', { className: 'v4-field-label' }, '头像图标'),
            h('div', { className: 'v4-option-grid' },
              PRESET_AVATARS.map((av) => h('button', {
                key: av,
                type: 'button',
                className: `v4-option-chip${avatar === av ? ' is-selected' : ''}`,
                onClick: () => setAvatar(av),
              },
                renderPresetAvatarIcon(av, 15),
                h('span', null, AVATAR_LABELS[av] || av))))),

          error && h('div', { className: 'v4-profile-error' }, error),

          h('div', { className: 'v4-profile-actions' },
            h('button', { type: 'button', className: 'v4-ghost-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'v4-primary-btn', disabled: saving }, saving ? '保存中…' : '保存'))))))
}
