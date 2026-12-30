/**
 * Compact semantic snapshot helpers & @ref addressing.
 * Adapted from citrolabs/ego-lite (MIT License, Copyright (c) 2026 CitroLabs).
 */
import type { BrowserSnapshotRef, BrowserSnapshotResult } from '@dshbot/protocol'

interface SnapshotTreeNode {
  text: string
  children: SnapshotTreeNode[]
}

export interface StoredRefEntry {
  refId: string
  backendNodeId?: number
  role?: string
  name?: string
  loc?: string
  nth?: number
  frameId?: string
  frameProvenance?: 'page' | 'frame' | 'unknown'
}

export interface RawSnapshotNode {
  role?: string
  name?: string
  value?: string
  refId?: string | number
  loc?: string
  backendNodeId?: number
  frameId?: string
  frameProvenance?: 'page' | 'frame' | 'unknown'
  children?: RawSnapshotNode[]
}

/**
 * Quote-aware lookup for `[ref=...` metadata so a literal `[ref=` inside an
 * accessible name is never mistaken for node metadata.
 */
function findSnapshotMetadataStart(text: string): number {
  let quoted = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (quoted && ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && text.startsWith('[ref=', i) && (i === 0 || /\s/.test(text[i - 1]))) {
      return i
    }
  }
  return -1
}

function omitUnusableLocatorStatus(text: string): string {
  const metadataIndex = findSnapshotMetadataStart(text)
  if (metadataIndex < 0) return text
  const metadata = text.slice(metadataIndex)
  if (!metadata.endsWith(']')) return text
  const compacted = metadata.replace(
    /^(\[ref=[^,\]]+),\s*loc=(?:unstable|ambiguous)(?=,|\])/,
    '$1',
  )
  return compacted === metadata ? text : `${text.slice(0, metadataIndex)}${compacted}`
}

function isEmptySnapshotText(text: string): boolean {
  if (text === 'text') return true
  const match = text.match(/^text\s+("(?:\\.|[^"\\])*")$/)
  if (!match) return false
  try {
    const value = JSON.parse(match[1]) as unknown
    return typeof value === 'string' && value.replace(/[\s\p{Cf}]/gu, '') === ''
  } catch {
    return false
  }
}

function compactSnapshotNode(node: SnapshotTreeNode): SnapshotTreeNode[] {
  const text = omitUnusableLocatorStatus(node.text)
  const children = node.children.flatMap(compactSnapshotNode)
  if (isEmptySnapshotText(text)) return []
  if (text === 'container' && children.length === 0) return []
  if (text === 'container' && children.length === 1) return children
  return [{ text, children }]
}

function renderSnapshotTree(nodes: SnapshotTreeNode[], depth = 0, output: string[] = []): string[] {
  for (const node of nodes) {
    output.push(`${'  '.repeat(depth)}${node.text}`)
    renderSnapshotTree(node.children, depth + 1, output)
  }
  return output
}

/**
 * Remove redundant empty text and single-child wrapper containers from a
 * two-space-indented semantic snapshot tree without altering meaningful nodes.
 */
export function compactSnapshotContent(content: string): string {
  if (typeof content !== 'string' || content.length === 0) return content

  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const trailingNewline = content.endsWith(newline)
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0)
  const rootIndex = lines.findIndex((line) => line.trim() === 'root')
  if (rootIndex < 0) return content

  const roots: SnapshotTreeNode[] = []
  const stack: Array<{ indent: number; node: SnapshotTreeNode }> = []
  for (const line of lines.slice(rootIndex)) {
    const indent = line.length - line.trimStart().length
    if (indent % 2 !== 0) return content

    const node: SnapshotTreeNode = { text: line.trim(), children: [] }
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop()
    if (stack.length > 0) stack[stack.length - 1].node.children.push(node)
    else roots.push(node)
    stack.push({ indent, node })
  }

  const compacted = roots.flatMap(compactSnapshotNode)
  const rendered = [...lines.slice(0, rootIndex), ...renderSnapshotTree(compacted)].join(newline)
  return rendered + (trailingNewline ? newline : '')
}

/** Compact textual content and omit unstable/ambiguous locator sentinels. */
export function compactSnapshotResult<T extends { content?: string; refs?: BrowserSnapshotRef[] }>(
  result: T,
): T {
  if (!result || typeof result !== 'object') return result
  if (typeof result.content === 'string') {
    result.content = compactSnapshotContent(result.content)
  }
  for (const ref of result.refs ?? []) {
    if (ref.loc === 'unstable' || ref.loc === 'ambiguous') delete ref.loc
  }
  return result
}

/** Rewrite only `[ref=...` metadata tokens, never quoted accessible names. */
export function rewriteSnapshotRefIds(content: string, refIds: ReadonlyMap<string, string>): string {
  return content.replace(/[^\r\n]+/g, (line) => {
    const start = findSnapshotMetadataStart(line)
    if (start < 0) return line
    return (
      line.slice(0, start) +
      line
        .slice(start)
        .replace(/^\[ref=([^,\]]+)/, (metadata, refId: string) =>
          refIds.has(refId) ? `[ref=${refIds.get(refId)}` : metadata,
        )
    )
  })
}

export class RefMap {
  private readonly map = new Map<string, StoredRefEntry>()
  readonly allowFallback: boolean

  constructor({ allowFallback = true } = {}) {
    this.allowFallback = allowFallback
  }

  add(entry: StoredRefEntry): void {
    this.map.set(entry.refId, entry)
  }

  get(refId: string): StoredRefEntry | undefined {
    const normalized = parseRef(refId)
    return normalized ? this.map.get(normalized) : undefined
  }

  values(): StoredRefEntry[] {
    return [...this.map.values()]
  }

  clear(): void {
    this.map.clear()
  }

  get size(): number {
    return this.map.size
  }
}

export function parseRef(input: unknown): string | null {
  const trimmed = String(input ?? '').trim()
  for (const candidate of [
    trimmed.startsWith('@') ? trimmed.slice(1) : null,
    trimmed.startsWith('ref=') ? trimmed.slice(4) : null,
    trimmed,
  ]) {
    if (candidate && /^\d+$/.test(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * Convert a flat or nested DOM/control list (such as remote `/page` responses)
 * into a compact ego-lite-style indented snapshot with `@ref` ids.
 */
export function formatCompactDomSnapshot({
  url,
  title,
  text = '',
  controls = [],
  nodes,
  maxChars = 12_000,
}: {
  url: string
  title: string
  text?: string
  controls?: Array<{ role?: string; tag?: string; name?: string; text?: string; href?: string; selector?: string; x?: number; y?: number }>
  nodes?: RawSnapshotNode[]
  maxChars?: number
}): BrowserSnapshotResult {
  const refs: BrowserSnapshotRef[] = []
  let nextRef = 1

  const renderNode = (node: RawSnapshotNode, depth: number, out: string[]): void => {
    const role = String(node.role ?? 'container').trim() || 'container'
    const label = node.name !== undefined && node.name !== '' ? ` ${JSON.stringify(String(node.name).slice(0, 160))}` : ''
    const val = node.value !== undefined && node.value !== '' ? ` value=${JSON.stringify(String(node.value).slice(0, 120))}` : ''
    let meta = ''
    if (node.refId !== undefined && node.refId !== '') {
      const refId = String(node.refId)
      const locPart = node.loc && node.loc !== 'unstable' && node.loc !== 'ambiguous' ? `, loc=${node.loc}` : ''
      meta = ` [ref=${refId}${locPart}]`
      refs.push({
        refId,
        role: node.role,
        name: node.name,
        ...(node.loc && node.loc !== 'unstable' && node.loc !== 'ambiguous' ? { loc: node.loc } : {}),
        ...(node.frameId ? { frameId: node.frameId } : {}),
        ...(node.frameProvenance ? { frameProvenance: node.frameProvenance } : {}),
        ...(node.backendNodeId !== undefined ? { backendNodeId: node.backendNodeId } : {}),
      })
    }
    out.push(`${'  '.repeat(depth)}${role}${label}${val}${meta}`)
    for (const child of node.children ?? []) {
      renderNode(child, depth + 1, out)
    }
  }

  let content: string
  if (Array.isArray(nodes) && nodes.length > 0) {
    const lines = ['root']
    for (const n of nodes) renderNode(n, 1, lines)
    content = compactSnapshotContent(lines.join('\n'))
  } else {
    const lines: string[] = [
      `page url=${JSON.stringify(url || '')} title=${JSON.stringify(title || '')}`,
      'root',
    ]
    for (const ctrl of controls.slice(0, 100)) {
      const refId = String(nextRef++)
      const role = String(ctrl.role || ctrl.tag || 'control').toLowerCase()
      const label = String(ctrl.name || ctrl.text || ctrl.href || '').replace(/\s+/g, ' ').trim().slice(0, 120)
      const loc = ctrl.selector ? `, loc=${ctrl.selector}` : ''
      lines.push(`  ${role}${label ? ` ${JSON.stringify(label)}` : ''} [ref=${refId}${loc}]`)
      refs.push({
        refId,
        role,
        ...(label ? { name: label } : {}),
        ...(ctrl.selector ? { loc: ctrl.selector } : {}),
      })
    }
    const cleanText = String(text ?? '').replace(/\n{3,}/g, '\n\n').trim()
    if (cleanText) {
      const excerpt = cleanText.slice(0, Math.max(400, maxChars - lines.join('\n').length - 80))
      lines.push(`  text ${JSON.stringify(excerpt)}`)
    }
    content = compactSnapshotContent(lines.join('\n'))
  }

  if (content.length > maxChars) {
    content = content.slice(0, Math.max(200, maxChars - 32)).trimEnd() + '\n... [truncated]'
  }

  return {
    url,
    title,
    content,
    refs,
    compacted: true,
    capturedAt: Date.now(),
  }
}
