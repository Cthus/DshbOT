/**
 * Stateless Streamable HTTP MCP server for DshbOT Browser (zero external deps).
 * Design inspired by Yuikij/browsewright (MIT License, Copyright (c) 2026 Yuikij)
 * and citrolabs/ego-lite (MIT License, Copyright (c) 2026 CitroLabs).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { API_VERSION } from '@dshbot/protocol'
import { readJson, sendJson } from '../http.ts'
import type { BrowserService } from '../browser.ts'
import {
  MCP_RETURNS_PAGE_CONTENT,
  UNTRUSTED_WEB_CONTENT_NOTE,
  annotateMcpTool,
} from './policy.ts'
import type { BrowserMcpToolDescriptor } from './policy.ts'

export const MCP_PROTOCOL_VERSION = '2025-03-26'

const METHOD_NOT_ALLOWED_BODY = {
  jsonrpc: '2.0',
  error: {
    code: -32000,
    message: 'Method not allowed in stateless Streamable HTTP MCP mode. Use POST.',
  },
  id: null,
}

function buildTool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
): BrowserMcpToolDescriptor {
  const finalDesc = MCP_RETURNS_PAGE_CONTENT.has(name)
    ? `${description} ${UNTRUSTED_WEB_CONTENT_NOTE}`
    : description
  return {
    name,
    description: finalDesc,
    inputSchema,
    annotations: annotateMcpTool(name),
  }
}

export function buildBrowserMcpTools(): BrowserMcpToolDescriptor[] {
  return [
    buildTool(
      'get_live_view_url',
      'Return the live view URL (/live/browser/...), open pages, active profile, and takeover state for the active browser session.',
      { type: 'object', properties: {}, additionalProperties: false },
    ),
    buildTool(
      'list_auth_profiles',
      'List saved multi-account browser profiles (without exposing raw cookies/storage secrets) and indicate the active profile.',
      {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional case-insensitive filter on name, description, or URL' },
        },
        additionalProperties: false,
      },
    ),
    buildTool(
      'use_auth_profile',
      'Switch the active browser session to a saved profile by id or name, or pass null to reset to the default anonymous profile.',
      {
        type: 'object',
        properties: {
          authProfileId: { type: ['string', 'null'], description: 'Profile ID or null to reset to default' },
          name: { type: 'string', description: 'Alternative to authProfileId: match by profile name' },
          navigate: { type: 'boolean', description: 'Navigate to the profile URL after switching (default true)' },
        },
        additionalProperties: false,
      },
    ),
    buildTool(
      'navigate_page',
      'Navigate the active browser page to an http/https URL and return a compact semantic snapshot.',
      {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Target http/https URL' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    ),
    buildTool(
      'take_snapshot',
      'Capture a compact ego-lite-style semantic snapshot with [ref=N] handles (token-efficient).',
      { type: 'object', properties: {}, additionalProperties: false },
    ),
    buildTool(
      'click',
      'Click an element by @ref/ref id from take_snapshot or by viewport coordinates (x, y).',
      {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Element ref from take_snapshot, e.g. "@3" or "3"' },
          x: { type: 'number' },
          y: { type: 'number' },
        },
        additionalProperties: false,
      },
    ),
    buildTool(
      'fill',
      'Fill an input/textarea element identified by @ref from take_snapshot.',
      {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['ref', 'text'],
        additionalProperties: false,
      },
    ),
    buildTool(
      'type_text',
      'Type text into the currently focused element.',
      {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    ),
    buildTool(
      'press_key',
      'Press a keyboard key (Enter, Tab, Escape, Backspace, ArrowDown, ArrowUp, Control+a).',
      {
        type: 'object',
        properties: { key: { type: 'string' } },
        required: ['key'],
        additionalProperties: false,
      },
    ),
    buildTool(
      'scroll',
      'Scroll the page vertically by deltaY pixels (clamped to +-1200).',
      {
        type: 'object',
        properties: { y: { type: 'number' } },
        additionalProperties: false,
      },
    ),
    buildTool(
      'wait_for',
      'Wait briefly for page updates (clamped to 0-10000ms).',
      {
        type: 'object',
        properties: { ms: { type: 'number' } },
        additionalProperties: false,
      },
    ),
    buildTool(
      'run_script',
      'Execute a sandboxed multi-step JavaScript snippet (ego-browser style) against the active page in one round trip to save tokens. Exposed globals: goto, snapshot, click, fill, type, pressKey, scroll, wait, back, forward, reload, url, title, screenshot.',
      {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Async JavaScript body; use return to emit structured output.' },
          timeoutMs: { type: 'number', description: 'Optional timeout in ms (default 10000, max 20000).' },
        },
        required: ['code'],
        additionalProperties: false,
      },
    ),
    buildTool(
      'take_screenshot',
      'Capture the latest frame metadata (and optional base64 JPEG/PNG) from the active browser session.',
      { type: 'object', properties: {}, additionalProperties: false },
    ),
    buildTool(
      'set_takeover',
      'Claim or release human takeover lock on the active browser session.',
      {
        type: 'object',
        properties: {
          active: { type: 'boolean', description: 'true to take over (human control), false to hand back to agent' },
        },
        required: ['active'],
        additionalProperties: false,
      },
    ),
  ]
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

async function callTool(
  browser: BrowserService,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (name === 'get_live_view_url') return browser.liveView()
  if (name === 'list_auth_profiles') {
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
    const list = browser.listProfiles()
    const profiles = query
      ? list.profiles.filter((p) =>
          p.name.toLowerCase().includes(query)
          || p.description.toLowerCase().includes(query)
          || p.url.toLowerCase().includes(query),
        )
      : list.profiles
    return { activeProfileId: list.activeProfileId, profiles }
  }
  if (name === 'use_auth_profile') {
    const rawId = args.authProfileId === null ? null : (typeof args.authProfileId === 'string' ? args.authProfileId : undefined)
    const rawName = typeof args.name === 'string' ? args.name : undefined
    const navigate = args.navigate !== false
    return browser.useProfile({ id: rawId, name: rawName, navigate, actor: 'mcp' })
  }
  if (name === 'navigate_page') {
    return browser.execute({ action: 'goto', url: String(args.url ?? ''), actor: 'mcp' })
  }
  if (name === 'take_snapshot') {
    return browser.execute({ action: 'snapshot', actor: 'mcp' })
  }
  if (name === 'click') {
    return browser.execute({
      action: 'click',
      ref: args.ref !== undefined ? String(args.ref) : undefined,
      x: typeof args.x === 'number' ? args.x : undefined,
      y: typeof args.y === 'number' ? args.y : undefined,
      actor: 'mcp',
    })
  }
  if (name === 'fill') {
    return browser.execute({
      action: 'fill',
      ref: String(args.ref ?? ''),
      text: String(args.text ?? ''),
      actor: 'mcp',
    })
  }
  if (name === 'type_text') {
    return browser.execute({ action: 'type', text: String(args.text ?? ''), actor: 'mcp' })
  }
  if (name === 'press_key') {
    return browser.execute({ action: 'key', key: String(args.key ?? ''), actor: 'mcp' })
  }
  if (name === 'scroll') {
    return browser.execute({ action: 'scroll', y: typeof args.y === 'number' ? args.y : 400, actor: 'mcp' })
  }
  if (name === 'wait_for') {
    return browser.execute({ action: 'wait', ms: typeof args.ms === 'number' ? args.ms : 500, actor: 'mcp' })
  }
  if (name === 'run_script') {
    return browser.runScript({
      code: String(args.code ?? ''),
      timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
      actor: 'mcp',
    })
  }
  if (name === 'take_screenshot') {
    return browser.execute({ action: 'screenshot', actor: 'mcp' })
  }
  if (name === 'set_takeover') {
    return browser.setTakeover({ active: Boolean(args.active) })
  }
  throw new Error(`Unknown MCP tool: ${name}`)
}

export async function handleBrowserMcpRequest({
  req,
  res,
  browser,
  requestId,
}: {
  req: IncomingMessage
  res: ServerResponse
  browser: BrowserService
  requestId?: string
}): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    sendJson(res, 405, METHOD_NOT_ALLOWED_BODY, requestId)
    return
  }

  const body = (await readJson(req)) as JsonRpcRequest
  const id = body.id ?? null
  const method = String(body.method ?? '')

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    res.writeHead(202, { 'content-length': '0' })
    res.end()
    return
  }

  if (method === 'initialize') {
    sendJson(res, 200, jsonRpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: {
        name: 'dshbot-browser-mcp',
        version: API_VERSION,
      },
    }), requestId)
    return
  }

  if (method === 'ping') {
    sendJson(res, 200, jsonRpcResult(id, {}), requestId)
    return
  }

  if (method === 'tools/list') {
    sendJson(res, 200, jsonRpcResult(id, { tools: buildBrowserMcpTools() }), requestId)
    return
  }

  if (method === 'tools/call') {
    const params = body.params ?? {}
    const toolName = String(params.name ?? '')
    const args = (params.arguments && typeof params.arguments === 'object')
      ? (params.arguments as Record<string, unknown>)
      : {}
    try {
      const result = await callTool(browser, toolName, args)
      sendJson(res, 200, jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        isError: false,
      }), requestId)
    } catch (err) {
      sendJson(res, 200, jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: (err as Error)?.message ?? String(err) }) }],
        isError: true,
      }), requestId)
    }
    return
  }

  sendJson(res, 200, jsonRpcError(id, -32601, `Method not found: ${method}`), requestId)
}
