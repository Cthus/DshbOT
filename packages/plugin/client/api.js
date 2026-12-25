const API_BASE = '/dshbot-api/v4'

export async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    signal,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const mismatch = res.headers.get('x-dshbot-version-mismatch') === '1'
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), {
      status: res.status,
      code: data.code,
      mismatch,
    })
  }
  return { data, mismatch }
}

export function subscribeEvents(handlers, { onError, onOpen } = {}) {
  const es = new EventSource(`${API_BASE}/events`)
  es.onopen = () => onOpen?.()
  es.onerror = (err) => onError?.(err)
  for (const [event, fn] of Object.entries(handlers)) {
    es.addEventListener(event, (ev) => {
      try {
        fn(JSON.parse(ev.data))
      } catch {
        /* ignore malformed frame */
      }
    })
  }
  return () => es.close()
}
