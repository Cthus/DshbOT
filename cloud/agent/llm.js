/**
 * Small OpenAI-compatible chat client for the standalone Dot runtime.
 *
 * DSH remains the default host for the plugin, but the cloud runtime must not
 * need a DSH process. This client only speaks the standard chat-completions
 * shape (messages + function tools) and returns the assistant message plus any
 * tool calls. Streaming is intentionally left to a later layer; the service
 * already renders final turns and can receive synthetic stream events.
 */

const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1'
const DEFAULT_MODEL = 'deepseek-chat'

function endpointOf(baseUrl) {
  const base = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
}

export function createLlmClient(options = {}) {
  const baseUrl = options.baseUrl ?? process.env.DSHBOT_LLM_BASE_URL ?? DEFAULT_BASE_URL
  const apiKey = options.apiKey ?? process.env.DSHBOT_LLM_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? ''
  const model = options.model ?? process.env.DSHBOT_LLM_MODEL ?? DEFAULT_MODEL
  const fetchImpl = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? (Number(process.env.DSHBOT_LLM_TIMEOUT_MS) || 120_000)

  async function chat({ messages, tools, signal } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('当前 Node 没有 fetch，无法调用模型')
    if (apiKey === '') throw new Error('缺少模型 API key：请设置 DSHBOT_LLM_API_KEY')
    const body = { model, messages, stream: false }
    if (Array.isArray(tools) && tools.length > 0) {
      body.tools = tools
      body.tool_choice = 'auto'
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('模型请求超时')), timeoutMs)
    timer.unref?.()
    const abort = () => controller.abort(signal.reason)
    if (signal) {
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    let response
    try {
      response = await fetchImpl(endpointOf(baseUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      if (signal?.aborted) throw new Error('模型请求已取消')
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`模型服务返回 ${response.status}：${text.slice(0, 300)}`)
    }
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error('模型服务返回了无法解析的内容')
    }
    const message = data?.choices?.[0]?.message
    if (!message || typeof message !== 'object') throw new Error('模型服务没有返回 assistant 消息')
    const content = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('')
        : ''
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.filter(call => typeof call?.id === 'string' && typeof call?.function?.name === 'string')
      : []
    return { content, toolCalls }
  }

  return { model, chat }
}

export default createLlmClient
