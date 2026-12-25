import React from 'react'

const h = React.createElement

class MarkdownBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidUpdate(prev) {
    if (this.state.failed && prev.text !== this.props.text) {
      this.setState({ failed: false })
    }
  }
  render() {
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

export function SafeMarkdown({ text, renderer, labels }) {
  return h(MarkdownBoundary, { text, renderer, labels })
}
