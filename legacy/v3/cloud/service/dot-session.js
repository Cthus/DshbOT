// Only the single-Dot service allocated these IDs. The v2 task runner used
// dots-<uuid>, and a DSH session title can change independently of its owner.
const dedicatedId = /^dshbot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function sessionIdOf(dot) {
  const binding = dot?.conversation
  if (!binding || typeof dot.id !== 'string' || !dot.id || binding.dotId !== dot.id) return null
  return typeof binding.sessionId === 'string' && dedicatedId.test(binding.sessionId)
    ? binding.sessionId : null
}

// Load the profile independently of its execution session. Keep detached
// history for recovery, outside the live transcript, prompts and activity.
export function restoreProfile(state, raw) {
  const saved = Array.isArray(raw?.dots)
    ? raw.dots.filter(dot => dot && typeof dot === 'object' && !Array.isArray(dot)) : []
  const ownedId = dot => {
    if (raw.version >= 3 || Object.hasOwn(dot, 'conversation')) return sessionIdOf(dot)
    return sessionIdOf({ id: dot.id, conversation: { dotId: dot.id, sessionId: dot.sessionId } })
  }
  const selected = saved.find(ownedId) ?? saved[0]
  state.archivedDots = [
    ...(Array.isArray(raw?.archivedDots) ? raw.archivedDots : []),
    ...saved.filter(dot => dot !== selected),
  ]
  state.detachedConversations = Array.isArray(raw?.detachedConversations) ? [...raw.detachedConversations] : []
  if (!selected) return null

  const { id, cache, transcript, tasks, social } = selected
  const sessionId = ownedId(selected)
  if (sessionId) return { ...selected, conversation: { dotId: id, sessionId } }
  if (selected.conversation || selected.sessionId || cache?.sessionId) {
    state.detachedConversations.push({
      dotId: id, sessionId: selected.conversation?.sessionId ?? selected.sessionId ?? cache?.sessionId,
      cache, transcript, tasks, notice: social?.notice,
    })
    const timing = { ...social }
    delete timing.notice
    return { ...selected, conversation: null, cache: null, transcript: [], tasks: [], social: timing }
  }
  return { ...selected, conversation: null }
}

export function requireSession(agent, sessionId) {
  if (!sessionId || agent?.session?.id !== sessionId) {
    throw new Error('宿主返回的会话与 Dot 绑定不符，已拒绝访问')
  }
  return agent
}
