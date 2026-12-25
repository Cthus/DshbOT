/**
 * OpenAI-compatible chat completions client with streaming and tool calls.
 */

export function createLlmClient({
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-chat',
  fetchImpl = globalThis.fetch,
}) {
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`

  async function chat({ messages, tools = [], signal, onDelta }) {
    if (!apiKey) {
      throw new Error('缺少模型 API Key（请配置 DSHBOT_LLM_API_KEY 或 DEEPSEEK_API_KEY）')
    }
    const stream = typeof onDelta === 'function'
    const payload = {
      model,
      messages,
      ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
      stream,
    }
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`模型请求失败 HTTP ${res.status}: ${body.slice(0, 300)}`)
    }
    if (!stream || !res.body) {
      const data = await res.json()
      const msg = data.choices?.[0]?.message ?? {}
      return {
        content: typeof msg.content === 'string' ? msg.content : '',
        toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
      }
    }
    return readSseResponse(res.body, onDelta)
  }

  return { chat, model, endpoint }
}

async function readSseResponse(body, onDelta) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  const toolCalls = []

  const mergeToolCall = (delta) => {
    const idx = Number.isInteger(delta.index) ? delta.index : toolCalls.length
    if (!toolCalls[idx]) {
      toolCalls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } }
    }
    const target = toolCalls[idx]
    if (delta.id) target.id = delta.id
    if (delta.function?.name) target.function.name += delta.function.name
    if (delta.function?.arguments) target.function.arguments += delta.function.arguments
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw || raw === '[DONE]') continue
        let chunk
        try {
          chunk = JSON.parse(raw)
        } catch {
          continue
        }
        const delta = chunk.choices?.[0]?.delta
        if (!delta) continue
        if (typeof delta.content === 'string' && delta.content !== '') {
          content += delta.content
          onDelta(delta.content)
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) mergeToolCall(tc)
        }
      }
    }
  } finally {
    reader.releaseLock?.()
  }

  return {
    content,
    toolCalls: toolCalls.filter((tc) => tc && tc.function.name),
  }
}
