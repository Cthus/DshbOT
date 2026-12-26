import React from 'react'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'

const h = React.createElement

export type MarkdownRenderer = (props: { text: string; labels?: MarkdownLabels }) => unknown

interface MarkdownBoundaryProps {
  text: string
  renderer?: MarkdownRenderer
  labels?: MarkdownLabels
}

interface MarkdownBoundaryState {
  failed: boolean
}

class MarkdownBoundary extends React.Component<MarkdownBoundaryProps, MarkdownBoundaryState> {
  constructor(props: MarkdownBoundaryProps) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError(): MarkdownBoundaryState {
    return { failed: true }
  }

  componentDidUpdate(prev: MarkdownBoundaryProps): void {
    if (this.state.failed && prev.text !== this.props.text) {
      this.setState({ failed: false })
    }
  }

  render(): unknown {
    if (this.state.failed) {
      return h('div', { className: 'v4-md-fallback' }, String(this.props.text ?? ''))
    }
    const Renderer = this.props.renderer
    if (!Renderer) {
      return h('div', { className: 'v4-md-fallback' }, String(this.props.text ?? ''))
    }
    return h(Renderer, { text: this.props.text, labels: this.props.labels })
  }
}

export function SafeMarkdown({ text, renderer, labels }: MarkdownBoundaryProps): unknown {
  return h(MarkdownBoundary, { text, renderer, labels })
}
