/**
 * OpenAI-compatible chat completions client with streaming and tool calls.
 */
import { ERROR_CODES, ProtocolError, redactSecrets } from '@dshbot/protocol'

export interface ToolCallFunction {
  name: string
  arguments: string
}

export interface ToolCall {
  id: string
  type: 'function'
  function: ToolCallFunction
}

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>
  tool_calls?: ToolCall[]
  tool_call_id?: string
}

export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface LlmChatResult {
  content: string
  toolCalls: ToolCall[]
}

export interface LlmClient {
  model: string
  endpoint: string
  chat(input: {
    messages: LlmChatMessage[]
    tools?: ToolDefinition[]
    signal?: AbortSignal
    onDelta?: (delta: string) => void
  }): Promise<LlmChatResult>
}

export function createLlmClient({
  apiKey,
  baseUrl = 'https://api.deepseek.com/v1',
  model = 'deepseek-chat',
  fetchImpl = globalThis.fetch,
}: {
  apiKey: string
  baseUrl?: string
  model?: string
  fetchImpl?: typeof globalThis.fetch
}): LlmClient {
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`

  async function chat({
    messages,
    tools = [],
    signal,
    onDelta,
  }: {
    messages: LlmChatMessage[]
    tools?: ToolDefinition[]
    signal?: AbortSignal
    onDelta?: (delta: string) => void
  }): Promise<LlmChatResult> {
    if (!apiKey) {
      throw new ProtocolError(
        ERROR_CODES.LLM_NOT_CONFIGURED,
        '缺少模型 API Key',
        503,
        {
          layer: 'llm',
          hint: '请在云端环境文件 (/etc/dshbot/dshbot-v4.env) 中配置 DSHBOT_LLM_API_KEY 或 DEEPSEEK_API_KEY 后重启服务',
          details: { endpoint, model },
        },
      )
    }
    const stream = typeof onDelta === 'function'
    const payload = {
      model,
      messages,
      ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
      stream,
    }
    let res: Response
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
      })
    } catch (err) {
      const e = err as Error
      if (e?.name === 'AbortError') throw err
      throw new ProtocolError(
        ERROR_CODES.LLM_REQUEST_FAILED,
        `无法连接模型服务：${redactSecrets(e?.message ?? err)}`,
        502,
        {
          layer: 'llm',
          hint: '请检查云端服务器到模型 API 的网络连通性及 DSHBOT_LLM_BASE_URL 配置',
          details: { endpoint, model, cause: e?.name || 'Error' },
        },
      )
    }
    if (!res.ok) {
      const body = redactSecrets(await res.text().catch(() => '')).slice(0, 300)
      const isAuth = res.status === 401 || res.status === 403
      const isRate = res.status === 429
      throw new ProtocolError(
        isAuth ? ERROR_CODES.LLM_AUTH_FAILED : isRate ? ERROR_CODES.LLM_RATE_LIMIT : ERROR_CODES.LLM_REQUEST_FAILED,
        `模型请求失败（HTTP ${res.status}）${body ? `：${body}` : ''}`,
        res.status,
        {
          layer: 'llm',
          hint: isAuth
            ? '模型 API Key 无效或已过期，请检查 DSHBOT_LLM_API_KEY'
            : isRate
              ? '模型接口触发限流或余额不足，请稍后重试或检查账户额度'
              : '请检查 DSHBOT_LLM_MODEL 名称、请求参数或模型服务状态',
          details: { endpoint, model, upstreamStatus: res.status },
        },
      )
    }
    if (!stream || !res.body) {
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string; tool_calls?: ToolCall[] } }>
      }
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

async function readSseResponse(
  body: ReadableStream<Uint8Array>,
  onDelta: (delta: string) => void,
): Promise<LlmChatResult> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  const toolCalls: ToolCall[] = []

  const mergeToolCall = (delta: Partial<ToolCall> & { index?: number }): void => {
    const idx = Number.isInteger(delta.index) ? (delta.index as number) : toolCalls.length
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
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw || raw === '[DONE]') continue
        let chunk: {
          choices?: Array<{
            delta?: { content?: string; tool_calls?: Array<Partial<ToolCall> & { index?: number }> }
          }>
        }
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
