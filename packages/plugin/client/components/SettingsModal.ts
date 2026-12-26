import React, { type ChangeEvent, type SyntheticEvent } from 'react'
import type { DotPatch, DotProfile, Memory, Schedule, Topic } from '@dshbot/protocol'

const h = React.createElement

type SettingsTab = 'profile' | 'memories' | 'schedules'

export interface SettingsModalProps {
  dot: Pick<DotProfile, 'id' | 'name'>
  memories: Memory[]
  schedules: Schedule[]
  topics: Topic[]
  onSaveDot: (patch: DotPatch) => Promise<void> | void
  onAddMemory: (body: { content: string; kind: 'note' }) => void
  onDeleteMemory: (id: string) => void
  onAddSchedule: (body: { name: string; timeHhmm: string; prompt: string }) => void
  onDeleteSchedule: (id: string) => void
  onClose: () => void
}

export function SettingsModal({
  dot,
  memories,
  schedules,
  topics,
  onSaveDot,
  onAddMemory,
  onDeleteMemory,
  onAddSchedule,
  onDeleteSchedule,
  onClose,
}: SettingsModalProps): unknown {
  const [tab, setTab] = React.useState<SettingsTab>('profile')
  const [name, setName] = React.useState(dot?.name || 'Dot')
  const [memText, setMemText] = React.useState('')
  const [schName, setSchName] = React.useState('')
  const [schTime, setSchTime] = React.useState('09:00')
  const [schPrompt, setSchPrompt] = React.useState('')

  const tabs: Array<[SettingsTab, string]> = [
    ['profile', '资料'],
    ['memories', `记忆 (${memories.length})`],
    ['schedules', `定时 (${schedules.length})`],
  ]

  return h('div', {
    className: 'v4-scrim',
    onClick: (e: SyntheticEvent) => {
      if (e.target === e.currentTarget) onClose()
    },
  },
    h('div', { className: 'v4-modal', role: 'dialog', 'aria-label': 'DshbOT 设置' },
      h('div', { className: 'v4-modal-head' },
        h('strong', null, 'Dot 设置'),
        h('button', { type: 'button', className: 'v4-icon-btn', onClick: onClose }, '×')),
      h('div', { className: 'v4-tabs' },
        tabs.map(([id, label]) =>
          h('button', {
            key: id,
            type: 'button',
            className: `v4-tab${tab === id ? ' is-on' : ''}`,
            onClick: () => setTab(id),
          }, label))),
      h('div', { className: 'v4-modal-body' },
        tab === 'profile' && h('div', { className: 'v4-form-stack' },
          h('label', null, '名字',
            h('input', {
              value: name,
              maxLength: 40,
              onChange: (e: ChangeEvent<HTMLInputElement>) => setName(e.target.value),
            })),
          h('div', { className: 'v4-muted' }, `当前话题数：${topics.length}`),
          h('button', {
            type: 'button',
            className: 'v4-primary-btn',
            onClick: () => void onSaveDot({ name: name.trim() || 'Dot' }),
          }, '保存')),
        tab === 'memories' && h('div', { className: 'v4-form-stack' },
          h('div', { className: 'v4-inline-row' },
            h('input', {
              value: memText,
              placeholder: '添加一条长期记忆…',
              onChange: (e: ChangeEvent<HTMLInputElement>) => setMemText(e.target.value),
            }),
            h('button', {
              type: 'button',
              className: 'v4-primary-btn',
              disabled: !memText.trim(),
              onClick: () => {
                onAddMemory({ content: memText.trim(), kind: 'note' })
                setMemText('')
              },
            }, '添加')),
          memories.map((m) => h('div', { key: m.id, className: 'v4-list-row' },
            h('span', null, m.content),
            h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => onDeleteMemory(m.id) }, '删除')))),
        tab === 'schedules' && h('div', { className: 'v4-form-stack' },
          h('input', {
            value: schName,
            placeholder: '任务名（可选）',
            onChange: (e: ChangeEvent<HTMLInputElement>) => setSchName(e.target.value),
          }),
          h('input', {
            value: schTime,
            placeholder: 'HH:MM',
            onChange: (e: ChangeEvent<HTMLInputElement>) => setSchTime(e.target.value),
          }),
          h('textarea', {
            value: schPrompt,
            rows: 3,
            placeholder: '到点要执行的任务…',
            onChange: (e: ChangeEvent<HTMLTextAreaElement>) => setSchPrompt(e.target.value),
          }),
          h('button', {
            type: 'button',
            className: 'v4-primary-btn',
            disabled: !schPrompt.trim(),
            onClick: () => {
              onAddSchedule({ name: schName.trim(), timeHhmm: schTime.trim(), prompt: schPrompt.trim() })
              setSchName('')
              setSchPrompt('')
            },
          }, '添加定时任务'),
          schedules.map((s) => h('div', { key: s.id, className: 'v4-list-row' },
            h('span', null, `${s.timeHhmm} · ${s.name || s.prompt.slice(0, 24)}`),
            h('button', { type: 'button', className: 'v4-ghost-btn', onClick: () => onDeleteSchedule(s.id) }, '删除')))))))
}
