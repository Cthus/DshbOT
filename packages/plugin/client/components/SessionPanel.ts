/**
 * 右侧栏「开始」引导页（1:1 照搬 DSH 宿主 dsh-client-ui-sidebar-right 的 Guide 视图）
 */

import React from 'react'

const h = React.createElement

export interface SessionPanelProps {
  onOpenTab: (tab: 'runs' | 'mail' | 'browser') => void
  onOpenSettings: () => void
}

function CompassHeroIcon(): unknown {
  return h('svg', { width: 40, height: 40, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('circle', { cx: 12, cy: 12, r: 9.5 }),
    h('polygon', { points: '15.8 8.2 13.7 13.7 8.2 15.8 10.3 10.3 15.8 8.2', fill: 'currentColor', opacity: 0.28 }))
}

function FolderIcon(): unknown {
  return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: '#eab308', stroke: '#eab308', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }))
}

function TerminalBoxIcon(): unknown {
  return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: '#3b82f6', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('polyline', { points: '5 7 11 12 5 17' }),
    h('line', { x1: 12, y1: 17, x2: 19, y2: 17 }))
}

function GlobeBlueIcon(): unknown {
  return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: '#3b82f6', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('circle', { cx: 12, cy: 12, r: 9 }),
    h('line', { x1: 3.6, y1: 9, x2: 20.4, y2: 9 }),
    h('line', { x1: 3.6, y1: 15, x2: 20.4, y2: 15 }),
    h('path', { d: 'M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18' }))
}

function CubeIcon(): unknown {
  return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('path', { d: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z' }),
    h('polyline', { points: '3.27 6.96 12 12.01 20.73 6.96' }),
    h('line', { x1: 12, y1: 22.08, x2: 12, y2: 12 }))
}

function GridMoreIcon(): unknown {
  return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    h('rect', { x: 3, y: 3, width: 7, height: 7, rx: 1.5 }),
    h('rect', { x: 14, y: 3, width: 7, height: 7, rx: 1.5 }),
    h('rect', { x: 3, y: 14, width: 7, height: 7, rx: 1.5 }),
    h('path', { d: 'M17.5 14v7M14 17.5h7' }))
}

export function SessionPanel({ onOpenTab, onOpenSettings }: SessionPanelProps): unknown {
  return h('div', { className: 'v4-rs-guide' },
    h('div', { className: 'v4-rs-guide-hero' }, h(CompassHeroIcon)),

    h('button', { type: 'button', className: 'v4-rs-guide-entry', onClick: () => onOpenTab('mail') },
      h('span', { className: 'v4-rs-guide-icon' }, h(FolderIcon)),
      h('span', { className: 'v4-rs-guide-text' },
        h('span', { className: 'v4-rs-guide-title' }, '工作区文件'),
        h('span', { className: 'v4-rs-guide-desc' }, '浏览会话工作区的文件')),
      h('span', { className: 'v4-rs-guide-kbd' }, 'Ctrl + P')),

    h('button', { type: 'button', className: 'v4-rs-guide-entry', onClick: () => onOpenTab('runs') },
      h('span', { className: 'v4-rs-guide-icon' }, h(TerminalBoxIcon)),
      h('span', { className: 'v4-rs-guide-text' },
        h('span', { className: 'v4-rs-guide-title' }, '新建终端 ⌄'),
        h('span', { className: 'v4-rs-guide-desc' }, '在会话工作区运行命令')),
      h('span', { className: 'v4-rs-guide-kbd' }, 'Ctrl + `')),

    h('button', { type: 'button', className: 'v4-rs-guide-entry', onClick: () => onOpenTab('browser') },
      h('span', { className: 'v4-rs-guide-icon' }, h(GlobeBlueIcon)),
      h('span', { className: 'v4-rs-guide-text' },
        h('span', { className: 'v4-rs-guide-title' }, '浏览器'),
        h('span', { className: 'v4-rs-guide-desc' }, '浏览网页')),
      h('span', { className: 'v4-rs-guide-kbd' }, 'Ctrl + T')),

    h('button', { type: 'button', className: 'v4-rs-guide-entry', onClick: () => onOpenTab('runs') },
      h('span', { className: 'v4-rs-guide-icon' }, h(CubeIcon)),
      h('span', { className: 'v4-rs-guide-text' },
        h('span', { className: 'v4-rs-guide-title' }, '会话数据诊断'),
        h('span', { className: 'v4-rs-guide-desc' }, '在侧边栏分析当前会话原始日志和聊天分组数据'))),

    h('button', { type: 'button', className: 'v4-rs-guide-entry', onClick: onOpenSettings },
      h('span', { className: 'v4-rs-guide-icon' }, h(GridMoreIcon)),
      h('span', { className: 'v4-rs-guide-text' },
        h('span', { className: 'v4-rs-guide-title' }, '更多工具'))))
}
