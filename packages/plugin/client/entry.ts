import React from 'react'
import { MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import { App } from './App.ts'
import styles from './styles.css'

const h = React.createElement
const PANEL_ID = 'dshbot'
const MARKDOWN_LABELS: MarkdownLabels = {
  code: {
    copyLabel: '复制',
    copiedLabel: '已复制',
    toolbarLabels: {
      codeLabel: '代码',
      wrapLabel: '自动换行',
      unwrapLabel: '取消换行',
    },
  },
  footnotes: '脚注',
}

interface SlotProps {
  active?: boolean
  size?: number
}

interface ClientContext {
  get: (name: string) => { selectPanel: (id: string | null) => void } | undefined
  slots: {
    inject: (slotName: string, factory: () => unknown) => void
    register: (meta: Record<string, unknown>, render: (props: SlotProps) => unknown) => unknown
  }
}

export function apply(ctx: ClientContext): void {
  const layoutOf = () => ctx.get('layout')
  const toggle = (event: { preventDefault(): void; stopPropagation(): void }, active?: boolean): void => {
    const layout = layoutOf()
    if (!layout) return
    event.preventDefault()
    event.stopPropagation()
    try {
      layout.selectPanel(active ? null : PANEL_ID)
    } catch {
      /* ignore */
    }
  }

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 20,
    label: 'DshbOT',
  }, (props: SlotProps) => h('span', {
    className: 'dshbot-glyph',
    onClick: (event: { preventDefault(): void; stopPropagation(): void }) => toggle(event, props.active),
  }, h('svg', {
    width: props.size ?? 16,
    height: props.size ?? 16,
    viewBox: '0 0 16 16',
    'aria-hidden': 'true',
    focusable: 'false',
  },
    h('circle', { cx: 3.2, cy: 8, r: 1.7, fill: 'currentColor' }),
    h('circle', { cx: 8, cy: 8, r: 1.7, fill: 'currentColor' }),
    h('circle', { cx: 12.8, cy: 8, r: 1.7, fill: 'currentColor' })))))

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
  }, () => h(React.Fragment, null,
    h('style', null, styles),
    h(App, { markdownRenderer: MarkdownText, labels: MARKDOWN_LABELS }))))
}

export default {
  inject: ['slots'],
  apply,
}
