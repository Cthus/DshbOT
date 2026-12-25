/**
 * dshbot — browser half.
 *
 * One permanent Dot backed by the plugin's conversation API.
 */

window.__ModuleLoader__.load({
  id: 'dshbot',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { MarkdownText } = require('@deepseek-ai/dsh-client-ui-primitives')
    const labels = { code: { copyLabel: '复制', copiedLabel: '已复制', toolbarLabels: {
      codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消换行',
    } }, footnotes: '脚注' }
    const PANEL_ID = 'dshbot'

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
          return h('div', { className: 'dshbot-md-fallback' }, String(this.props.text ?? ''))
        }
        return h(MarkdownText, { text: this.props.text, labels: this.props.labels })
      }
    }

    function SafeMarkdown({ text }) {
      return h(MarkdownBoundary, { text, labels })
    }

    async function api(path, body, signal) {
      const response = await fetch(`/dshbot-api${path}`, {
        signal,
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw Object.assign(new Error(data.error ?? `HTTP ${response.status}`), { status: response.status, code: data.code })
      if (path === '/state') {
        const mismatch = response.headers.get('x-dshbot-version-mismatch') === '1'
        const pluginVersion = response.headers.get('x-dshbot-plugin-version')
        const cloudVersion = response.headers.get('x-dshbot-cloud-version')
        if (mismatch && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('dshbot:version-mismatch', { detail: { pluginVersion, cloudVersion } }))
        }
      }
      return data
    }

    const IMAGE_LIMIT = 4
    // Four ~700 KiB images stay under the bridge's historical 4 MiB body limit.
    const IMAGE_BYTES_LIMIT = 700 * 1024
    const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

    /** Downscale and convert one picked/pasted image into a small JPEG payload. */
    async function prepareImage(file) {
      if (!file || !IMAGE_TYPES.includes(file.type)) throw new Error('仅支持 PNG、JPEG、WebP、GIF 图片')
      let bitmap
      try {
        bitmap = await createImageBitmap(file)
      } catch {
        throw new Error('无法读取这张图片')
      }
      try {
        let edge = 1600
        let quality = 0.85
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height))
          const width = Math.max(1, Math.round(bitmap.width * scale))
          const height = Math.max(1, Math.round(bitmap.height * scale))
          const canvas = document.createElement('canvas')
          canvas.width = width
          canvas.height = height
          const context = canvas.getContext('2d')
          context.fillStyle = '#fff'
          context.fillRect(0, 0, width, height)
          context.drawImage(bitmap, 0, 0, width, height)
          const blob = await new Promise((resolve, reject) => canvas.toBlob(
            value => value ? resolve(value) : reject(new Error('图片转换失败')), 'image/jpeg', quality,
          ))
          if (blob.size <= IMAGE_BYTES_LIMIT) {
            const dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result))
              reader.onerror = () => reject(new Error('图片读取失败'))
              reader.readAsDataURL(blob)
            })
            return { id: Math.random().toString(36).slice(2), mime: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1), url: dataUrl }
          }
          if (quality > 0.55) quality -= 0.15
          else {
            edge = Math.max(64, Math.round(edge * 0.75))
            quality = 0.8
          }
        }
        throw new Error('图片过大，压缩后仍超过 1MB')
      } finally {
        bitmap.close?.()
      }
    }

    function MessageImages({ images }) {
      if (!Array.isArray(images) || images.length === 0) return null
      return h('div', { className: 'dshbot-msg-images' },
        images.map((image, index) => h('img', {
          key: index, alt: '图片', loading: 'lazy',
          src: image.url ?? `data:${image.mime};base64,${image.data}`,
        })))
    }

    // The authenticated profile supplies the cache key. Never guess which
    // conversation to show from the last browser visit or a sidebar selection.
    let profile, loadingProfile
    function loadProfile() {
      loadingProfile ??= api('/state', undefined, AbortSignal.timeout(12000)).then(({ dots, recoveryError }) => {
        if (!dots?.[0]) throw new Error(recoveryError || '无法读取 Dot')
        profile = dots[0]
        return profile
      }).finally(() => { loadingProfile = null })
      return loadingProfile
    }

    // A Dot has one timeline. The string key holds its sync cursor, while
    // [dotId, position] holds one turn. Never rewrite the entire conversation.
    const PAGE_SIZE = 12
    let database
    function historyDB() {
      database ??= new Promise((resolve, reject) => {
        const request = indexedDB.open('dshbot-chat', 1)
        request.onupgradeneeded = () => request.result.createObjectStore('history')
        request.onblocked = () => reject(new Error('本地记录暂时不可用'))
        request.onerror = () => reject(request.error)
        request.onsuccess = () => resolve(request.result)
      })
      return database
    }

    function localTurns(rows, offset) {
      // Both runtimes count turns from 1. Local positions keep increasing
      // even if a replacement runtime starts counting at 1 again.
      return rows.map(row => ({ ...row, position: offset + Number(row.id) }))
    }

    // Each activity keeps its own local timeline inside the same IndexedDB
    // store. The default activity keeps the legacy dot.id scope so existing
    // cached turns stay readable after the upgrade.
    const DEFAULT_ACTIVITY = 'activity-default'
    function historyScope(dot, activityId) {
      return !activityId || activityId === DEFAULT_ACTIVITY ? dot.id : dot.id + '::' + activityId
    }

    async function openHistory(dot, activityId) {
      const db = await historyDB()
      const scope = historyScope(dot, activityId)
      return new Promise((resolve, reject) => {
        const tx = db.transaction('history', 'readwrite')
        const store = tx.objectStore('history')
        let head
        tx.onabort = () => reject(tx.error)
        tx.oncomplete = () => resolve(head)
        const current = store.get(scope)
        current.onsuccess = () => {
          head = current.result
          if (head) {
            // A replacement execution session can restart its turn counter.
            // Preserve the previous positions and reset only the sync cursor.
            if (head.sessionId !== dot.sessionId) {
              head = { sessionId: dot.sessionId, seq: null, offset: head.latest, latest: head.latest }
              store.put(head, scope)
            }
            return
          }
          // Upgrade the old bounded snapshot only for the verified binding.
          const oldKey = [scope, dot.sessionId]
          const old = store.get(oldKey)
          old.onsuccess = () => {
            const rows = localTurns(old.result?.rows ?? [], 0)
            head = { sessionId: dot.sessionId, seq: old.result?.seq ?? null, offset: 0, latest: rows[0]?.position ?? 0 }
            for (const row of rows) store.put(row, [scope, row.position])
            store.put(head, scope)
            if (old.result) store.delete(oldKey)
          }
        }
      })
    }

    async function localPage(scope, end, limit) {
      if (end <= 0) return []
      const db = await historyDB()
      return new Promise((resolve, reject) => {
        const store = db.transaction('history').objectStore('history')
        const range = IDBKeyRange.bound([scope, Math.max(1, end - limit + 1)], [scope, end])
        const request = store.getAll(range)
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const rows = request.result.reverse()
          // An offline interval can leave a gap. Fetch the missing page
          // before joining the two sides of it.
          const gap = rows.findIndex((row, i) => row.position !== end - i)
          resolve(gap < 0 ? rows : rows.slice(0, gap))
        }
      })
    }

    async function saveTurns(dot, activityId, seq, rows, latest) {
      const db = await historyDB()
      const scope = historyScope(dot, activityId)
      return new Promise((resolve, reject) => {
        const tx = db.transaction('history', 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        const store = tx.objectStore('history')
        const request = store.get(scope)
        request.onsuccess = () => {
          const head = request.result
          if (!head || head.sessionId !== dot.sessionId || (latest && head.seq > seq)) return
          for (const row of rows) store.put(row, [scope, row.position])
          if (latest) store.put({ ...head, seq, latest: rows[0]?.position ?? head.latest }, scope)
        }
      })
    }

    const faces = ['🤖', '👻', '🐥', '🪐', '🦊', '🐸', '🎧', '🐳', '😎', '🔎']
    const WEEKDAYS = [[1, '一'], [2, '二'], [3, '三'], [4, '四'], [5, '五'], [6, '六'], [7, '日']]
    const ALL_WEEKDAYS = WEEKDAYS.map(([value]) => value)
    const selectedWeekdays = task => task.weekdays?.length ? task.weekdays : ALL_WEEKDAYS
    function Face({ value }) {
      if (value && value !== '🤖' && value !== '●') return h('span', { className: 'dshbot-face' }, value)
      return h('span', { className: 'dshbot-face dshbot-bot', 'aria-hidden': true }, h('i', null, '›_'))
    }

    // Coin-flip annulus loader modeled on the dots intro: the ring turns
    // edge-on into a slit and back, keeping the video's squash/stretch feel.
    function DotRing({ large = false, className = '' }) {
      return h('span', {
        className: 'dshbot-ring' + (large ? ' is-lg' : '') + (className ? ' ' + className : ''),
        'aria-hidden': 'true',
      })
    }

    function Overlay({ label, onClose, children }) {
      const ref = React.useRef(null)
      React.useLayoutEffect(() => {
        const dialog = ref.current
        dialog.showModal()
        return () => dialog.close()
      }, [])
      const dismiss = () => {
        const dialog = ref.current
        if (dialog.dataset.leaving) return
        dialog.dataset.leaving = 'true'
        Promise.allSettled(dialog.getAnimations({ subtree: true }).map(a => a.finished))
          .then(() => { if (dialog.open) onClose() })
      }
      return h('dialog', {
        ref, className: 'dshbot-scrim', 'aria-label': label,
        onCancel: event => { event.preventDefault(); dismiss() },
        onClick: event => { if (event.target === event.currentTarget) dismiss() },
      }, children(dismiss))
    }

    function useDotStatus() {
      const [state, setState] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [nonce, refresh] = React.useReducer(n => n + 1, 0)
      React.useEffect(() => {
        let disposed = false
        async function load() {
          try {
            const next = await api('/state')
            if (!disposed) { setState(next); setFailure('') }
          } catch (error) {
            if (!disposed) setFailure(error.message)
          }
        }
        void load()
        const timer = setInterval(load, 15000)
        return () => { disposed = true; clearInterval(timer) }
      }, [nonce])
      return { state, failure, refresh }
    }

    function StatusLines({ state, failure }) {
      const dot = state?.dots?.[0]
      const time = value => value
        ? new Date(value).toLocaleString('zh-CN', { timeZone: state.timeZone, hour12: false })
        : '等待检查'
      const rows = [
        ['云端连接', failure ? '断开' : state ? '已连接' : '读取中…'],
        ['会话状态', failure ? '未知' : !state ? '读取中…' : state.ready === false ? '未就绪' : !dot ? '读取中…' : dot.running ? '执行中' : dot.attached ? '在线 · 空闲' : '未连接'],
        ['最近检查', !state ? '读取中…' : time(state.lastCheckAt)],
      ]
      const recovery = state?.recoveryError
      return h(React.Fragment, null,
        h('div', { className: 'dshbot-status' }, rows.map(([label, value]) =>
          h('div', { key: label }, h('span', null, label), h('strong', null, value)))),
        recovery && h('div', { className: 'dshbot-error', role: 'alert' }, '恢复错误 · ' + recovery),
        state?.migrationNotice && h('div', { className: 'dshbot-muted', role: 'status' }, state.migrationNotice),
        failure && h('div', { className: 'dshbot-error', role: 'alert' }, '连接失败 · ' + failure))
    }

    function MemoryPanel({ dotId }) {
      const [view, setView] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [filter, setFilter] = React.useState('')
      const [draft, setDraft] = React.useState({ kind: 'fact', text: '' })
      const load = React.useCallback(async () => {
        try {
          const data = await api('/memory?dotId=' + encodeURIComponent(dotId))
          setView(data.memory)
          setFailure('')
        } catch (error) { setFailure(error.message) }
      }, [dotId])
      React.useEffect(() => { void load() }, [load])
      const run = async action => {
        if (busy) return
        setBusy(true)
        setFailure('')
        try {
          await action()
          await load()
        } catch (error) { setFailure(error.message) }
        finally { setBusy(false) }
      }
      const kinds = [['preference', '偏好'], ['fact', '背景'], ['todo', '待办'], ['note', '记录']]
      const entries = view?.entries ?? []
      const needle = filter.trim().toLowerCase()
      const shown = needle === '' ? entries : entries.filter(entry =>
        entry.text.toLowerCase().includes(needle)
        || entry.tags.some(tag => tag.toLowerCase().includes(needle)))
      const add = () => {
        const text = draft.text.trim()
        if (text === '') return
        void run(async () => {
          await api('/memory/save', { dotId, kind: draft.kind, text })
          setDraft(current => ({ ...current, text: '' }))
        })
      }
      return h('div', { className: 'dshbot-memory' },
        h('div', { className: 'dshbot-memory-bar' },
          h('span', { className: 'dshbot-muted' }, view === null ? '读取中…' : `共 ${view.total} 条`),
          h('input', {
            placeholder: '筛选', 'aria-label': '筛选记忆',
            value: filter, onChange: event => setFilter(event.target.value),
          })),
        shown.length === 0
          ? h('p', { className: 'dshbot-empty' }, entries.length === 0
            ? '还没有长期记忆。在聊天里说「记住…」，或在这里添加。'
            : '没有匹配的记忆。')
          : h('div', { className: 'dshbot-memory-list' }, shown.map(entry =>
            h('div', { key: entry.id, className: 'dshbot-memory-row' },
              h('span', { className: 'dshbot-memory-kind' }, entry.label),
              h('span', { className: 'dshbot-memory-text' }, entry.text),
              h('button', {
                className: 'dshbot-icon dshbot-memory-action',
                title: entry.pinned ? '取消置顶' : '置顶',
                'aria-label': entry.pinned ? '取消置顶' : '置顶',
                'aria-pressed': entry.pinned,
                onClick: () => void run(() => api('/memory/save', { dotId, id: entry.id, pinned: !entry.pinned })),
              }, entry.pinned ? '★' : '☆'),
              h('button', {
                className: 'dshbot-icon dshbot-memory-action',
                title: '删除', 'aria-label': '删除这条记忆',
                onClick: () => void run(() => api('/memory/delete', { dotId, id: entry.id })),
              }, '×')))),
        h('div', { className: 'dshbot-memory-add' },
          h('select', {
            'aria-label': '记忆类型', value: draft.kind,
            onChange: event => setDraft({ ...draft, kind: event.target.value }),
          }, kinds.map(([value, label]) => h('option', { key: value, value }, label))),
          h('input', {
            placeholder: '记一条，比如「不吃辣」', 'aria-label': '新记忆内容', maxLength: 200,
            value: draft.text,
            onChange: event => setDraft({ ...draft, text: event.target.value }),
            onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); add() } },
          }),
          h('button', { className: 'dshbot-ghost', disabled: busy || draft.text.trim() === '', onClick: add }, '添加')),
        failure && h('div', { className: 'dshbot-error', role: 'alert' }, failure))
    }

    function DotSettings({ dot, activities = [], mode = 'settings', onSave, onReconnect, onClose }) {
      const savedMailbox = dot.mailbox || {}
      const settingsActivities = activities
      const scheduleActivityOptions = [
        ['', '自动（按任务创建活动）'],
        ...settingsActivities.map(item => [item.id, item.title]),
      ]
      const knownActivity = id => id && settingsActivities.some(item => item.id === id)
      const savedSchedules = Array.isArray(dot.schedules)
        ? dot.schedules.map(task => ({
            ...task, weekdays: [...(task.weekdays || [])],
            activityId: knownActivity(task.activityId) ? task.activityId : '',
          }))
        : dot.routine && (dot.routine.prompt || dot.routine.enabled)
          ? [{
              id: '', title: '', time: dot.routine.time || '09:00', weekdays: [],
              prompt: dot.routine.prompt || '', enabled: dot.routine.enabled === true, activityId: '',
            }]
          : []
      const [draft, setDraft] = React.useState({
        id: dot.id,
        name: dot.name,
        emoji: !dot.emoji || dot.emoji === '●' ? '🤖' : dot.emoji,
        greet: dot.greet !== false,
        chat: dot.chat !== false,
        browser: dot.browser === true,
        schedules: savedSchedules,
        mailbox: {
          ...savedMailbox,
          imap: { ...(savedMailbox.imap || {}), password: '' },
          smtp: { ...(savedMailbox.smtp || {}), password: '' },
        },
      })
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState('')
      const [mailNote, setMailNote] = React.useState('')
      const [mailBusy, setMailBusy] = React.useState(false)
      const { state, failure: statusFailure, refresh } = useDotStatus()
      const set = patch => setDraft(current => ({ ...current, ...patch }))
      const setSchedule = (index, patch) => setDraft(current => ({
        ...current,
        schedules: current.schedules.map((task, i) => i === index ? { ...task, ...patch } : task),
      }))
      const addSchedule = () => setDraft(current => ({
        ...current,
        schedules: [...current.schedules, { title: '', time: '09:00', weekdays: [], prompt: '', enabled: true, activityId: '' }],
      }))
      const removeSchedule = index => setDraft(current => ({
        ...current,
        schedules: current.schedules.filter((_, i) => i !== index),
      }))
      const toggleDay = (index, day) => setDraft(current => ({
        ...current,
        schedules: current.schedules.map((task, i) => {
          if (i !== index) return task
          const selected = selectedWeekdays(task)
          const next = selected.includes(day)
            ? selected.length === 1 ? selected : selected.filter(value => value !== day)
            : [...selected, day].sort((a, b) => a - b)
          return { ...task, weekdays: next.length === 7 ? [] : next }
        }),
      }))
      const mail = patch => setDraft(current => ({ ...current, mailbox: { ...current.mailbox, ...patch } }))
      const server = (kind, patch) => setDraft(current => ({
        ...current,
        mailbox: { ...current.mailbox, [kind]: { ...current.mailbox[kind], ...patch } },
      }))
      const toggle = (label, checked, change) => h('label', { className: 'dshbot-switch' }, label,
        h('input', { type: 'checkbox', role: 'switch', checked, onChange: event => change(event.target.checked) }))
      const mailAddress = draft.mailbox.mode === 'domain'
        ? `${draft.mailbox.localpart || 'dot'}@${draft.mailbox.domain || 'example.com'}`
        : draft.mailbox.mode === 'local'
          ? `${draft.mailbox.localpart || 'dot'}@dshbot.local`
          : (draft.mailbox.address || '未设置')
      const MAIL_PRESETS = {
        qq: { label: 'QQ 邮箱', imap: { host: 'imap.qq.com', port: 993, secure: true }, smtp: { host: 'smtp.qq.com', port: 465, secure: true } },
        '163': { label: '163 邮箱', imap: { host: 'imap.163.com', port: 993, secure: true }, smtp: { host: 'smtp.163.com', port: 465, secure: true } },
        gmail: { label: 'Gmail', imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true } },
        outlook: { label: 'Outlook', imap: { host: 'outlook.office365.com', port: 993, secure: true }, smtp: { host: 'smtp.office365.com', port: 587, secure: false } },
      }
      const applyMailPreset = key => {
        const preset = MAIL_PRESETS[key]
        if (!preset) return
        setDraft(current => ({
          ...current,
          mailbox: {
            ...current.mailbox,
            imap: { ...current.mailbox.imap, ...preset.imap },
            smtp: { ...current.mailbox.smtp, ...preset.smtp },
          },
        }))
        setMailNote(`已填入 ${preset.label} 常用服务器参数，请填写账号和客户端授权码。`)
      }
      const mailServer = (kind, label) => h('div', { className: 'dshbot-mail-server' },
        h('strong', null, label),
        h('div', { className: 'dshbot-mail-grid' },
          h('input', {
            placeholder: '服务器', 'aria-label': label + '服务器',
            value: draft.mailbox[kind]?.host ?? '', onChange: event => server(kind, { host: event.target.value }),
          }),
          h('input', {
            type: 'number', min: 1, max: 65535, placeholder: '端口', 'aria-label': label + '端口',
            value: draft.mailbox[kind]?.port ?? '', onChange: event => server(kind, { port: Number(event.target.value) }),
          }),
          h('input', {
            placeholder: '账号', 'aria-label': label + '账号',
            value: draft.mailbox[kind]?.user ?? '', onChange: event => server(kind, { user: event.target.value }),
          }),
          h('input', {
            type: 'password', placeholder: draft.mailbox[kind]?.hasPassword ? '授权码已保存，留空不修改' : '授权码',
            'aria-label': label + '授权码', autoComplete: 'new-password',
            value: draft.mailbox[kind]?.password ?? '', onChange: event => server(kind, { password: event.target.value }),
          })),
        toggle(label + ' SSL/TLS 加密', draft.mailbox[kind]?.secure !== false, secure => server(kind, { secure })))
      const runMail = async (action, success) => {
        if (mailBusy) return
        setMailBusy(true)
        setMailNote('')
        try { success(await action()) }
        catch (error) { setMailNote(error.message) }
        finally { setMailBusy(false) }
      }
      const save = async () => {
        if (busy) return
        setBusy(true)
        setFailure('')
        try { await onSave(draft) }
        catch (error) { setFailure(error.message); setBusy(false) }
      }
      const isProfile = mode === 'profile'
      return h(Overlay, { label: isProfile ? 'Dot 资料' : 'Dot 设置', onClose }, dismiss =>
        h('div', { className: 'dshbot-dialog dshbot-config' },
          h('div', { className: 'dshbot-config-body' },
            h('strong', null, isProfile ? 'Dot 资料与状态' : 'Dot 设置'),
            isProfile && h(React.Fragment, null,
              h(Face, { value: draft.emoji }),
              h('div', { className: 'dshbot-field dshbot-name' },
                h('input', {
                  'aria-label': '名字',
                  value: draft.name,
                  autoFocus: true,
                  maxLength: 40,
                  placeholder: '比如「调研助手」',
                  onChange: event => set({ name: event.target.value }),
                })),
              h('div', { className: 'dshbot-faces' }, faces.map(icon => h('button', {
                key: icon, 'aria-label': '头像 ' + icon, 'aria-pressed': draft.emoji === icon,
                onClick: () => set({ emoji: icon }),
              }, h(Face, { value: icon })))),
              h('div', { className: 'dshbot-section' },
                h('div', { className: 'dshbot-section-head' },
                  h('span', null, '服务器状态'),
                  h('button', { type: 'button', className: 'dshbot-ghost', onClick: refresh }, '刷新')),
                h(StatusLines, { state, failure: statusFailure }),
                h('button', { type: 'button', className: 'dshbot-ghost', onClick: onReconnect }, '重新连接会话'))),
            !isProfile && h(React.Fragment, null,
              h('details', { className: 'dshbot-section' },
                h('summary', null, '定时任务', h('span', { className: 'dshbot-muted' },
                  draft.schedules.length ? ` · ${draft.schedules.length} 项` : ' · 暂无')),
                h('div', { className: 'dshbot-schedules' },
                  h('div', { className: 'dshbot-section-head' },
                    h('span', { className: 'dshbot-muted' }, '按云端时区自动执行'),
                    h('button', { className: 'dshbot-ghost', type: 'button', onClick: addSchedule }, '+ 添加')),
                  draft.schedules.length === 0 && h('div', { className: 'dshbot-muted' }, '还没有定时任务。直接对 Dot 说「每天早上 9 点帮我……」即可创建。'),
                  draft.schedules.map((task, index) => {
                    const days = selectedWeekdays(task)
                    const dayLabel = days.length === 7 ? '每天' : days.map(v => WEEKDAYS.find(([d]) => d === v)?.[1] ?? '').join('、')
                    return h('details', { className: 'dshbot-schedule-fold', key: task.id || index },
                      h('summary', null,
                        h('strong', null, task.title || '未命名任务'),
                        h('span', { className: 'dshbot-muted' }, `${task.time || '09:00'} · ${dayLabel || '未设星期'} · ${task.enabled ? '已启用' : '已停用'}`)),
                      h('div', { className: 'dshbot-schedule' },
                        h('div', { className: 'dshbot-schedule-head' },
                          h('input', {
                            'aria-label': '任务名称', placeholder: '任务名称', maxLength: 120,
                            value: task.title || '', onChange: event => setSchedule(index, { title: event.target.value }),
                          }),
                          h('button', {
                            className: 'dshbot-ghost', type: 'button', 'aria-label': '删除任务',
                            onClick: () => removeSchedule(index),
                          }, '删除')),
                        h('div', { className: 'dshbot-schedule-when' },
                          h('input', {
                            type: 'time', 'aria-label': '执行时间', value: task.time || '09:00',
                            onChange: event => setSchedule(index, { time: event.target.value }),
                          }),
                          h('div', { className: 'dshbot-weekdays', role: 'group', 'aria-label': '执行星期' },
                            WEEKDAYS.map(([value, label]) => {
                              const on = days.includes(value)
                              return h('button', {
                                key: value, type: 'button', className: 'dshbot-day' + (on ? ' dshbot-day-on' : ''),
                                'aria-label': '星期' + label, 'aria-pressed': on,
                                onClick: () => toggleDay(index, value),
                              }, label)
                            }))),
                        toggle('启用', task.enabled === true, enabled => setSchedule(index, { enabled })),
                        h('label', { className: 'dshbot-schedule-activity' },
                          h('span', { className: 'dshbot-muted' }, '归属活动'),
                          h('select', {
                            'aria-label': '归属活动',
                            value: task.activityId || '',
                            onChange: event => setSchedule(index, { activityId: event.target.value }),
                          }, scheduleActivityOptions.map(([value, label]) =>
                            h('option', { key: value || 'auto', value }, label)))),
                        h('textarea', {
                          rows: 3, maxLength: 4000, 'aria-label': '任务内容', placeholder: '到点要 Dot 做什么',
                          value: task.prompt || '', onChange: event => setSchedule(index, { prompt: event.target.value }),
                        })))
                  }))),
              h('details', { className: 'dshbot-section' },
                h('summary', null, '长期记忆'),
                h(MemoryPanel, { dotId: draft.id })),
              h('details', { className: 'dshbot-section' },
                h('summary', null, '独立邮箱', h('span', { className: 'dshbot-muted' }, ' · ' + (draft.mailbox.enabled ? mailAddress : '未启用'))),
                toggle('启用独立邮箱', draft.mailbox.enabled === true, enabled => mail({ enabled })),
                draft.mailbox.enabled && h(React.Fragment, null,
                  h('label', { className: 'dshbot-field' }, '邮箱类型',
                    h('select', {
                      value: draft.mailbox.mode || 'imap',
                      onChange: event => mail({ mode: event.target.value }),
                    },
                    h('option', { value: 'imap' }, '接入现有邮箱（IMAP/SMTP）'),
                    h('option', { value: 'domain' }, '自有域名邮箱（catch-all 收信）'),
                    h('option', { value: 'local' }, '本地虚拟邮箱（不联网）'))),
                  draft.mailbox.mode === 'imap'
                    ? h('label', { className: 'dshbot-field' }, '邮箱地址',
                        h('input', { type: 'email', placeholder: 'dot@example.com', value: draft.mailbox.address ?? '',
                          onChange: event => mail({ address: event.target.value }) }))
                    : h('div', { className: 'dshbot-mail-grid' },
                        h('input', { placeholder: '地址前缀', 'aria-label': '地址前缀', value: draft.mailbox.localpart ?? '',
                          onChange: event => mail({ localpart: event.target.value }) }),
                        draft.mailbox.mode === 'domain' && h('input', { placeholder: 'example.com', 'aria-label': '邮箱域名',
                          value: draft.mailbox.domain ?? '', onChange: event => mail({ domain: event.target.value }) })),
                  h('label', { className: 'dshbot-field' }, '发件人名字',
                    h('input', { placeholder: 'Dot', value: draft.mailbox.name ?? '',
                      onChange: event => mail({ name: event.target.value }) })),
                  draft.mailbox.mode !== 'local' && h(React.Fragment, null,
                    h('div', { className: 'dshbot-mail-actions' },
                      Object.entries(MAIL_PRESETS).map(([key, preset]) => h('button', {
                        key, type: 'button', className: 'dshbot-ghost', onClick: () => applyMailPreset(key),
                      }, preset.label))),
                    mailServer('imap', 'IMAP 收信'),
                    mailServer('smtp', 'SMTP 发信'),
                    h('small', { className: 'dshbot-muted' }, '授权码保存在本机 state.json，保存后密码不会再显示。')),
                  toggle('允许 Dot 直接回信', draft.mailbox.autoReply !== false, autoReply => mail({ autoReply })),
                  h('div', { className: 'dshbot-mail-actions' },
                    h('button', { className: 'dshbot-ghost', disabled: mailBusy, onClick: () => runMail(
                      () => api('/mailbox/test', { dotId: draft.id, mailbox: draft.mailbox }),
                      result => setMailNote((result.imap?.ok ? 'IMAP 正常' : 'IMAP 失败：' + (result.imap?.error || ''))
                        + ' · ' + (result.smtp?.ok ? 'SMTP 正常' : 'SMTP 失败：' + (result.smtp?.error || '')))) }, '测试连接'),
                    h('button', { className: 'dshbot-ghost', disabled: mailBusy, onClick: () => runMail(
                      () => api('/mailbox/check', { dotId: draft.id }),
                      result => setMailNote(result.delivered ? `收到 ${result.delivered} 封新邮件` : '没有新邮件')) }, '立即收信')),
                  mailNote && h('div', { className: 'dshbot-mail-note' }, mailNote))),
              h('details', { className: 'dshbot-section' },
                h('summary', null, '运行状态'),
                h('div', { className: 'dshbot-section-head' }, h('span', null, '连接信息'),
                  h('button', { className: 'dshbot-ghost', onClick: refresh }, '刷新')),
                h(StatusLines, { state, failure: statusFailure }),
                h('button', { className: 'dshbot-ghost', onClick: onReconnect }, '重新连接会话'))),
          ),
          h('div', { className: 'dshbot-dialog-actions' }, h('span', { className: 'dshbot-grow' }),
            failure && h('div', { className: 'dshbot-error', role: 'alert' }, failure),
            h('button', { className: 'dshbot-ghost', onClick: dismiss }, '取消'),
            h('button', { className: 'dshbot-primary', disabled: busy || draft.name.trim() === '', onClick: save }, busy ? '保存中…' : '保存'))))
    }

    function DotChat({
      dot, activities = [], activityId, attempt, onInvalid, onOpenBrowser, onOpenPanel, fontSize, onFontSize,
      onSwitchActivity, onFollowActivity, onActivitiesChanged,
    }) {
      const [rows, setRows] = React.useState([])
      const [pending, setPending] = React.useState([])
      const [running, setRunning] = React.useState(false)
      const [streaming, setStreaming] = React.useState('')
      const [cached, setCached] = React.useState(false)
      const [offline, setOffline] = React.useState(false)
      const [loaded, setLoaded] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const [replyTo, setReplyTo] = React.useState(null)
      const [attachments, setAttachments] = React.useState([])
      const [imageBusy, setImageBusy] = React.useState(false)
      const [imageNote, setImageNote] = React.useState('')
      const [sending, setSending] = React.useState(false)
      const [stopping, setStopping] = React.useState(false)
      const [answering, setAnswering] = React.useState(false)
      const [ask, setAsk] = React.useState(null)
      const [answerDraft, setAnswerDraft] = React.useState('')
      const [failure, setFailure] = React.useState('')
      const [browserTakeover, setBrowserTakeover] = React.useState(null)
      const thread = React.useRef(null)
      const pinned = React.useRef(true)
      const fileInput = React.useRef(null)
      const inputRef = React.useRef(null)
      const plusRef = React.useRef(null)
      const [plusOpen, setPlusOpen] = React.useState(false)
      const [creatingActivity, setCreatingActivity] = React.useState(false)

      React.useEffect(() => {
        if (!plusOpen) return
        const onPointerDown = event => {
          if (plusRef.current && !plusRef.current.contains(event.target)) setPlusOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setPlusOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [plusOpen])

      const quickNewActivity = async () => {
        setPlusOpen(false)
        if (creatingActivity) return
        setCreatingActivity(true)
        try {
          const title = '新活动 ' + (activities.length + 1)
          const result = await api('/activities/save', { dotId: dot.id, title })
          onActivitiesChanged?.(result.activities)
          if (result.activity?.id) onSwitchActivity?.(result.activity.id)
          onOpenPanel?.('activity')
        } catch (err) {
          setFailure(err.message)
        } finally {
          setCreatingActivity(false)
        }
      }

      const loadOlder = React.useRef(null)
      const wake = React.useRef(null)
      const scrollAnchor = React.useRef(null)
      const [visible, setVisible] = React.useState(PAGE_SIZE)
      const [more, setMore] = React.useState(false)
      const [reading, setReading] = React.useState(false)
      const [storageFailed, setStorageFailed] = React.useState(false)
      const [historyError, setHistoryError] = React.useState('')

      React.useEffect(() => {
        if (!activityId) {
          setRows([])
          setPending([])
          setMore(false)
          setLoaded(true)
          setRunning(false)
          setStreaming('')
          setCached(false)
          setOffline(false)
          setAsk(null)
          setBrowserTakeover(null)
          setFailure('')
          setHistoryError('')
          setReplyTo(null)
          return
        }
        let disposed = false
        let timer, seq
        let failures = 0
        let live = []
        let hasMore = false
        let paging = false
        let syncing = false
        let sentAt = 0
        let offset = 0
        let storageReady = false
        const scope = historyScope(dot, activityId)
        const base = '/recent?' + new URLSearchParams({ dotId: dot.id, sessionId: dot.sessionId, activityId })
        const storageError = () => { if (!disposed) setStorageFailed(true) }
        // Switching activities swaps the whole visible timeline; never keep
        // another activity's rows, ask card or stream in this view.
        setRows([])
        setPending([])
        setMore(false)
        setLoaded(false)
        setVisible(PAGE_SIZE)
        setRunning(false)
        setStreaming('')
        setCached(false)
        setOffline(false)
        setAsk(null)
        setBrowserTakeover(null)
        setFailure('')
        setHistoryError('')
        setReplyTo(null)
        pinned.current = true
        const update = (rows, older) => {
          live = rows
          hasMore = older
          if (!disposed) {
            setRows(rows)
            setMore(older)
            setLoaded(true)
          }
        }
        const persist = (rows, latest) => {
          if (storageReady && Number.isInteger(seq) && rows.length) {
            void saveTurns(dot, activityId, seq, rows, latest).catch(storageError)
          }
        }
        const request = async query => {
          const data = await api(base + query, undefined, AbortSignal.timeout(12000))
          // A bridge can still be connected to a pre-pagination service.
          // Render its latest window without writing unscoped data to disk.
          if (data.sessionId === undefined && !query.startsWith('&before=')) {
            return { ...data, seq: null, more: false }
          }
          if (data.sessionId !== dot.sessionId) throw Object.assign(new Error('会话已变化'), { status: 409 })
          return data
        }
        async function earlier(manual) {
          const cursor = live.at(-1)
          if (paging || !cursor || !hasMore) return
          paging = true
          setReading(true)
          setHistoryError('')
          try {
            let rows = storageReady ? await localPage(scope, cursor.position - 1, 48).catch(storageError) : []
            if (disposed || live.at(-1)?.position !== cursor.position) return
            let more = rows?.at(-1)?.position > 1
            if (!rows?.length) {
              // Only the active execution session can serve a remote cursor.
              if (cursor.position <= offset) {
                update(live, false)
                return
              }
              const page = await request('&before=' + encodeURIComponent(cursor.id))
              if (disposed || live.at(-1)?.position !== cursor.position) return
              rows = localTurns(page.rows, offset)
              more = page.more || (offset > 0 && rows.length > 0)
              persist(rows, false)
            }
            update(live.concat(rows), more)
            if (manual) reveal()
          } catch {
            if (!disposed && manual) setHistoryError('无法读取更早的对话，请重试。')
          } finally {
            paging = false
            if (!disposed) setReading(false)
          }
        }
        loadOlder.current = () => earlier(true)
        let prefetched = false
        async function sync() {
          if (syncing || disposed) return
          clearTimeout(timer)
          syncing = true
          try {
            if (!document.hidden) {
              const cursor = Number.isInteger(seq) && live[0]?.position > offset
                ? '&seq=' + seq + (live.length ? '&through=' + encodeURIComponent(live[0].id) : '') : ''
              const data = await request(cursor)
              // Finish caching a response already in flight when the panel closes.
              if (!data.cached) {
                seq = data.seq
                if (data.rows?.length) {
                  const incoming = localTurns(data.rows, offset)
                  const end = incoming.at(-1).position
                  const tail = live.findIndex(row => row.position === end - 1)
                  const previous = tail < 0 ? [] : live.slice(tail)
                  if (!disposed && !pinned.current && data.delta && incoming.length > 1) {
                    setVisible(count => count + incoming.length - 1)
                  }
                  update(incoming.concat(previous), previous.length ? hasMore : end > 1)
                  persist(incoming, true)
                }
                if (!disposed && !prefetched && hasMore && live.length < 60 && !data.running) {
                  prefetched = true
                  void earlier(false)
                }
              } else if (!live.length && data.rows) {
                update(localTurns(data.rows, offset), offset > 0)
              }
              if (disposed) return
              failures = 0
              setOffline(false)
              setLoaded(true)
              setCached(data.cached === true)
              setRunning(data.running === true)
              setStreaming(typeof data.streaming === 'string' ? data.streaming : '')
              setAsk(data.ask ?? null)
              setBrowserTakeover(data.browserTakeover ?? null)
              if ('fontSize' in data) onFontSize?.(data.fontSize ?? null)
              if (Array.isArray(data.activities)) onActivitiesChanged?.(data.activities)
              if (data.activeActivityId && data.activeActivityId !== activityId) onFollowActivity?.(data.activeActivityId)
              setPending(list => (list.length === 0 ? list : list.filter(item =>
                !live.some(row => (row.messages || []).some(message => message.role === 'user' && !message.scheduled
                  && message.text === item.text && (message.images?.length ?? 0) === (item.images?.length ?? 0))))))
            }
          } catch (error) {
            if (disposed) return
            if ([401, 403, 409].includes(error.status)) {
              onInvalid()
              return
            }
            if (++failures >= 2) setOffline(true)
          } finally {
            syncing = false
            const interval = !failures && Date.now() - sentAt < 2000 ? 250 : Math.min(10000, 1000 * 2 ** failures)
            if (!disposed) timer = setTimeout(sync, interval)
          }
        }
        async function start() {
          const local = await Promise.race([
            openHistory(dot, activityId).catch(storageError),
            new Promise(resolve => setTimeout(resolve, 1000)),
          ])
          if (disposed) return
          if (!local) storageError()
          if (local) {
            offset = local.offset
            storageReady = true
            const rows = await localPage(scope, local.latest, PAGE_SIZE).catch(storageError)
            if (disposed) return
            if (rows?.length) {
              seq = local.seq
              update(rows, rows.at(-1).position > 1)
              setCached(true)
            }
          }
          wake.current = () => { sentAt = Date.now(); void sync() }
          document.addEventListener('visibilitychange', sync)
          void sync()
        }
        void start()
        return () => {
          disposed = true
          clearTimeout(timer)
          document.removeEventListener('visibilitychange', sync)
          wake.current = loadOlder.current = null
        }
      }, [dot.id, dot.sessionId, activityId, attempt, onFontSize])

      function reveal() {
        const node = thread.current
        if (node) scrollAnchor.current = node.scrollHeight - node.scrollTop
        setVisible(count => count + PAGE_SIZE)
      }

      React.useLayoutEffect(() => {
        const node = thread.current
        if (!node) return
        if (scrollAnchor.current !== null) {
          node.scrollTop = node.scrollHeight - scrollAnchor.current
          scrollAnchor.current = null
        } else if (pinned.current) node.scrollTop = node.scrollHeight
      }, [rows, visible, pending, streaming, ask])

      const addImages = async files => {
        const list = Array.from(files ?? []).filter(file => file && (file.type || '').startsWith('image/'))
        if (list.length === 0) return
        setImageNote('')
        const room = IMAGE_LIMIT - attachments.length
        if (room <= 0) {
          setImageNote(`最多发送 ${IMAGE_LIMIT} 张图片`)
          return
        }
        if (list.length > room) setImageNote(`最多发送 ${IMAGE_LIMIT} 张图片，已忽略多余的图片`)
        setImageBusy(true)
        try {
          const settled = await Promise.allSettled(list.slice(0, room).map(prepareImage))
          const ready = settled.filter(result => result.status === 'fulfilled').map(result => result.value)
          const failed = settled.find(result => result.status === 'rejected')
          if (ready.length > 0) setAttachments(current => [...current, ...ready].slice(0, IMAGE_LIMIT))
          if (failed) setImageNote(String(failed.reason?.message ?? failed.reason))
        } catch (error) {
          setImageNote(String(error?.message ?? error))
        } finally {
          setImageBusy(false)
        }
      }

      const send = async () => {
        const text = draft.trim()
        if ((text === '' && attachments.length === 0) || sending || imageBusy) return
        setSending(true)
        setFailure('')
        try {
          const pictures = attachments
          const rawTarget = replyTo?.activityId || activityId
          const target = rawTarget && rawTarget !== 'all' ? rawTarget : ''
          const result = await api('/message', {
            dotId: dot.id, text, ...(target ? { activityId: target } : {}),
            ...(replyTo ? { replyTo: { turn: replyTo.turn, ...(target ? { activityId: target } : {}), excerpt: replyTo.excerpt } } : {}),
            ...(pictures.length > 0 ? { images: pictures.map(image => ({ mime: image.mime, data: image.data })) } : {}),
          })
          setDraft('')
          setAttachments([])
          setImageNote('')
          setReplyTo(null)
          if (Array.isArray(result?.dot?.activities)) onActivitiesChanged?.(result.dot.activities)
          if (result?.activityId && result.activityId !== activityId && activityId !== 'all') {
            // The first message auto-created an activity, or a reply was planned
            // into another activity; follow it there.
            onSwitchActivity?.(result.activityId)
          } else {
            const item = {
              key: 'pending-' + Math.random().toString(36).slice(2), text, images: pictures,
              replyTo: replyTo ? { excerpt: replyTo.excerpt } : null,
            }
            pinned.current = true
            setPending(list => [...list, item])
            setTimeout(() => setPending(list => list.filter(entry => entry.key !== item.key)), 20000)
          }
          void wake.current?.()
        } catch (error) {
          setFailure(error.message)
        } finally {
          setSending(false)
        }
      }

      const startReply = message => {
        const rawActivity = message.activityId && message.activityId !== 'all'
          ? message.activityId
          : (activityId && activityId !== 'all' ? activityId : (dot.activeActivityId || activities[0]?.id || ''))
        setReplyTo({
          turn: message.turn,
          excerpt: String(message.text || '').replace(/\s+/g, ' ').trim().slice(0, 140) || '（图片）',
          activityId: rawActivity,
        })
        setFailure('')
      }

      const stop = async () => {
        if (stopping) return
        setStopping(true)
        setFailure('')
        try { await api('/stop', { dotId: dot.id }) }
        catch (error) { setFailure(error.message) }
        finally { setStopping(false) }
      }

      const answer = async value => {
        const text = String(value ?? '').trim()
        if (!ask || text === '' || answering) return
        setAnswering(true)
        setFailure('')
        try {
          await api('/ask/answer', { dotId: dot.id, id: ask.id, answer: text })
          setAsk(null)
          setAnswerDraft('')
        } catch (error) {
          setFailure(error.message)
        } finally {
          setAnswering(false)
        }
      }

      const messages = rows.slice(0, visible).reverse().flatMap(row => (row.messages || []).map((message, index) => ({
        key: String(row.position) + ':' + message.role + ':' + index,
        role: message.scheduled ? 'scheduled' : message.role, text: message.text, images: message.images,
        turn: row.id, activityId: row.activityId || activityId, replyTo: message.replyTo || null,
      })))
      const latest = rows[0]
      const stream = streaming.trim()
      const last = messages[messages.length - 1]
      const showStream = running && stream !== '' && !(last?.role === 'assistant' && last.text.trim() === stream)
      const toolStatus = running && latest?.tool
        ? '正在处理 · ' + latest.tool + ' · 已调用工具 ' + latest.steps + ' 次'
        : ''
      const hint = !running
        ? latest?.status === 'blocked' ? '消息未送达：Dot 的会话被归档，已自动恢复，请重新发送。'
          : latest?.status === 'error' && !latest.reply ? '本轮执行失败，未收到回复。'
            : cached ? '正在同步对话…' : ''
        : ''
      const chatFontSize = Number.isInteger(fontSize) && fontSize >= 10 && fontSize <= 22 ? fontSize : null
      const secondaryFontSize = chatFontSize === null
        ? null : Math.min(chatFontSize - 1, Math.max(13, chatFontSize - 2))
      const chatStyle = chatFontSize === null ? undefined : {
        '--dsh-content-font-size': chatFontSize + 'px',
        '--dsh-content-font-delta': (chatFontSize - 14) + 'px',
        '--dsh-content-font-size-secondary': secondaryFontSize + 'px',
        '--dsh-content-font-delta-secondary': (secondaryFontSize - 13) + 'px',
      }

      return h('div', { className: 'dshbot-native', style: chatStyle },
        h('div', {
          className: 'dshbot-thread', ref: thread, role: 'log', 'aria-live': 'polite', 'aria-label': 'Dot 对话',
          onScroll: event => {
            const node = event.currentTarget
            pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80
          },
        },
          h('div', { className: 'dshbot-thread-inner' },
            (visible < rows.length || more) && h('button', {
              type: 'button', className: 'dshbot-ghost dshbot-earlier', disabled: reading && visible >= rows.length,
              onClick: () => visible < rows.length ? reveal() : loadOlder.current?.(),
            }, reading && visible >= rows.length ? '正在加载…' : '查看更早的对话'),
            historyError && h('div', { className: 'dshbot-error', role: 'alert' }, historyError),
            messages.map(message => {
              const actTitle = message.activityId && activities.find(item => item.id === message.activityId)?.title
              return h('div', { key: message.key, className: 'dshbot-msg-row is-' + message.role },
                h('div', { className: 'dshbot-msg-col' },
                  activityId === 'all' && actTitle && h('button', {
                    type: 'button', className: 'dshbot-act-tag',
                    title: '仅查看「' + actTitle + '」的对话',
                    onClick: () => onSwitchActivity?.(message.activityId),
                  }, actTitle),
                  h('div', { className: 'dshbot-msg is-' + message.role },
                    message.replyTo?.excerpt && h('div', { className: 'dshbot-quote' }, '回复：' + message.replyTo.excerpt),
                    message.role === 'assistant'
                      ? h(SafeMarkdown, { text: message.text })
                      : h(React.Fragment, null,
                        h(MessageImages, { images: message.images }),
                        message.text ? h(React.Fragment, null, message.text) : null))),
                message.role !== 'scheduled' && h('button', {
                  type: 'button', className: 'dshbot-reply-btn', title: '回复这条消息（自动归入该活动上下文）', 'aria-label': '回复这条消息',
                  onClick: () => startReply(message),
                }, '回复'))
            }),
            pending.map(message => h('div', { key: message.key, className: 'dshbot-msg is-user' },
              message.replyTo?.excerpt && h('div', { className: 'dshbot-quote' }, '回复：' + message.replyTo.excerpt),
              h(MessageImages, { images: message.images }),
              message.text ? h(React.Fragment, null, message.text) : null)),
            showStream && h('div', { key: 'stream', className: 'dshbot-msg is-assistant', 'data-streaming': true },
              h(SafeMarkdown, { text: stream })),
            ask && h('div', { className: 'dshbot-ask', role: 'group', 'aria-label': '需要你回答' },
              h('strong', null, ask.options?.length ? '需要你确认' : '需要你回答'),
              h('p', null, ask.question),
              ask.options?.length
                ? h('div', { className: 'dshbot-ask-options' }, ask.options.map(option => h('button', {
                  key: option, type: 'button', className: 'dshbot-ghost', disabled: answering,
                  onClick: () => void answer(option),
                }, option)))
                : h('form', {
                  className: 'dshbot-ask-form',
                  onSubmit: event => { event.preventDefault(); void answer(answerDraft) },
                },
                  h('input', {
                    value: answerDraft, disabled: answering, 'aria-label': '回答', placeholder: '输入回答',
                    onChange: event => setAnswerDraft(event.target.value),
                  }),
                  h('button', {
                    className: 'dshbot-primary', type: 'submit', disabled: answering || answerDraft.trim() === '',
                  }, answering ? '提交中…' : '回答'))),
            browserTakeover && h('div', { className: 'dshbot-takeover-card', role: 'group', 'aria-label': '浏览器需要你操作' },
              h('div', { className: 'dshbot-takeover-head' },
                h('span', { className: 'dshbot-live-dot', 'data-state': 'waiting', 'aria-hidden': 'true' }),
                h('div', { className: 'dshbot-takeover-meta' },
                  h('strong', null, '需要你操作浏览器'),
                  h('span', null, `${dot.name || 'Dot'} 的云浏览器`))),
              h('p', null, browserTakeover.reason || '请在浏览器里核对并完成需要的操作。'),
              h('div', { className: 'dshbot-takeover-foot' },
                h('small', null, '打开面板后由你决定是否接管。'),
                h('button', { type: 'button', className: 'dshbot-primary', onClick: () => onOpenBrowser?.() }, '查看浏览器'))),
            storageFailed && h('div', { className: 'dshbot-empty' }, '浏览器无法保存本地记录，当前使用服务端历史。'),
            running && !showStream && h('div', {
              className: 'dshbot-msg is-assistant dshbot-thinking', role: 'status', 'aria-label': 'Dot 正在回复',
            },
              h('div', { className: 'dshbot-thinking-line' },
                h(DotRing, null),
                h('span', { className: 'dshbot-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'))),
              toolStatus ? h('small', { className: 'dshbot-thinking-tool' }, toolStatus) : null),
            hint && h('div', { className: 'dshbot-empty' }, hint),
            failure && h('div', { className: 'dshbot-error', role: 'alert' }, failure),
            offline && h('div', { className: 'dshbot-error' }, '消息同步中断，正在重连…'),
            !activityId && h('div', { className: 'dshbot-empty' },
              '发第一条消息时会自动创建活动。活动用来隔离不同话题的上下文，之后 Dot 会在换话题时自动新建或切换。'),
            !loaded && messages.length === 0 && h('div', { className: 'dshbot-thread-boot', role: 'status' },
              h(DotRing, null), h('span', null, '正在打开会话…')))),
        h('form', {
          className: 'dshbot-composer',
          onSubmit: event => { event.preventDefault(); void send() },
          onDragOver: event => { if (event.dataTransfer?.types?.includes('Files')) event.preventDefault() },
          onDrop: event => {
            const files = event.dataTransfer?.files
            if (!files?.length) return
            event.preventDefault()
            void addImages(files)
          },
          onPaste: event => {
            const files = [...(event.clipboardData?.items ?? [])]
              .filter(item => item.kind === 'file' && (item.type || '').startsWith('image/'))
              .map(item => item.getAsFile())
              .filter(Boolean)
            if (files.length === 0) return
            event.preventDefault()
            void addImages(files)
          },
        },
          attachments.length > 0 && h('div', { className: 'dshbot-attachments', 'aria-label': '待发送的图片' },
            attachments.map((image, index) => h('div', { key: image.id ?? index, className: 'dshbot-attachment' },
              h('img', { src: image.url, alt: '待发送图片' }),
              h('button', {
                type: 'button', title: '移除图片', 'aria-label': '移除图片', disabled: sending,
                onClick: () => setAttachments(list => list.filter((_, item) => item !== index)),
              }, '×')))),
          imageNote && h('div', { className: 'dshbot-image-note', role: 'status' }, imageNote),
          replyTo && h('div', { className: 'dshbot-reply-bar', role: 'group', 'aria-label': '回复消息' },
            h('div', { className: 'dshbot-reply-text' },
              h('strong', null, '回复'), h('span', null, replyTo.excerpt)),
            h('label', { className: 'dshbot-reply-activity' },
              h('span', null, '归入活动'),
              h('select', {
                'aria-label': '回复归入活动', value: replyTo.activityId,
                onChange: event => setReplyTo(current => current ? { ...current, activityId: event.target.value } : current),
              }, activities.map(item => h('option', { key: item.id, value: item.id }, item.title)))),
            h('button', {
              type: 'button', className: 'dshbot-reply-cancel', title: '取消回复', 'aria-label': '取消回复',
              onClick: () => setReplyTo(null),
            }, '×')),
          h('div', { className: 'dshbot-composer-row' },
            h('input', {
              ref: fileInput, type: 'file', hidden: true, multiple: true,
              accept: IMAGE_TYPES.join(','),
              onChange: event => {
                void addImages(event.target.files)
                event.target.value = ''
              },
            }),
            h('div', { className: 'dshbot-plus-wrap', ref: plusRef },
              plusOpen && h('div', { className: 'dshbot-plus-menu', role: 'menu', 'aria-label': '快捷操作' },
                h('button', {
                  type: 'button', role: 'menuitem',
                  disabled: sending || imageBusy || attachments.length >= IMAGE_LIMIT,
                  onClick: () => { setPlusOpen(false); fileInput.current?.click() },
                },
                  h('span', { className: 'dshbot-menu-ico' }, h(Icon, { name: 'image' })),
                  h('span', { className: 'dshbot-menu-label' },
                    h('strong', null, '上传图片'),
                    h('small', null, `已选 ${attachments.length}/${IMAGE_LIMIT} · 也可直接粘贴或拖入`))),
                h('button', {
                  type: 'button', role: 'menuitem', disabled: creatingActivity,
                  onClick: () => void quickNewActivity(),
                },
                  h('span', { className: 'dshbot-menu-ico' }, h(Icon, { name: 'plus' })),
                  h('span', { className: 'dshbot-menu-label' },
                    h('strong', null, '新建活动'),
                    h('small', null, '开启独立上下文的话题'))),
                h('div', { className: 'dshbot-menu-sep' }),
                dot.browser && h('button', {
                  type: 'button', role: 'menuitem',
                  onClick: () => { setPlusOpen(false); onOpenBrowser?.() },
                },
                  h('span', { className: 'dshbot-menu-ico' }, h(Icon, { name: 'browser' })),
                  h('span', { className: 'dshbot-menu-label' },
                    h('strong', null, '云浏览器'),
                    h('small', null, '查看或接管远端网页'))),
                h('button', {
                  type: 'button', role: 'menuitem',
                  onClick: () => { setPlusOpen(false); onOpenPanel?.('activity') },
                },
                  h('span', { className: 'dshbot-menu-ico' }, h(Icon, { name: 'history' })),
                  h('span', { className: 'dshbot-menu-label' },
                    h('strong', null, '活动与任务'),
                    h('small', null, '查看执行记录与切换话题'))),
                h('button', {
                  type: 'button', role: 'menuitem',
                  onClick: () => { setPlusOpen(false); onOpenPanel?.('mail') },
                },
                  h('span', { className: 'dshbot-menu-ico' }, h(Icon, { name: 'mail' })),
                  h('span', { className: 'dshbot-menu-label' },
                    h('strong', null, '独立邮箱'),
                    h('small', null, '收发与模拟邮件'))),
                h('button', {
                  type: 'button', role: 'menuitem',
                  onClick: () => {
                    setPlusOpen(false)
                    setDraft(prev => prev ? `${prev}\n查看我的记忆` : '查看我的记忆')
                    inputRef.current?.focus?.()
                  },
                },
                  h('span', { className: 'dshbot-menu-ico' }, h(Icon, { name: 'settings' })),
                  h('span', { className: 'dshbot-menu-label' },
                    h('strong', null, '查看记忆'),
                    h('small', null, '列出当前保存的长期记忆')))),
              h('button', {
                type: 'button', className: 'dshbot-attach' + (plusOpen ? ' is-open' : ''),
                title: '快捷操作与上传图片', 'aria-label': '打开快捷菜单', 'aria-expanded': plusOpen,
                disabled: sending || imageBusy,
                onClick: () => setPlusOpen(open => !open),
              }, imageBusy ? h('span', { className: 'dshbot-attach-busy', 'aria-hidden': true }, '…') : h(Icon, { name: 'plus' }))),
            h('textarea', {
              ref: inputRef, className: 'dshbot-input', rows: 1, value: draft, disabled: sending,
              'aria-label': '给 ' + dot.name + ' 发消息', placeholder: '发消息给 ' + dot.name + '…',
              onChange: event => setDraft(event.target.value),
              onKeyDown: event => {
                if (event.key !== 'Enter' || event.shiftKey) return
                if (event.nativeEvent?.isComposing || event.keyCode === 229) return
                event.preventDefault()
                void send()
              },
            }),
            running && h('button', {
              type: 'button', className: 'dshbot-stop', disabled: stopping, onClick: () => void stop(),
            }, stopping ? '停止中…' : '停止'),
            h('button', {
              className: 'dshbot-send', type: 'submit', title: '发送', 'aria-label': '发送',
              disabled: sending || imageBusy || (draft.trim() === '' && attachments.length === 0),
            }, sending ? '…' : '发送'))))
    }

    function Icon({ name }) {
      const paths = {
        history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l-3 2',
        browser: 'M4 5h16a1 1 0 0 1 1 1v13H3V6a1 1 0 0 1 1-1M3 9h18M7 5v4',
        settings: 'M3 6h9m6 0h3M3 18h3m6 0h9M18 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M12 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
        mail: 'M3 5h18v14H3zM3 5l9 7 9-7',
        close: 'M6 6l12 12M6 18 18 6',
        down: 'M6 9l6 6 6-6',
        image: 'M4 5h16v14H4zM4 17l4.5-4.5 3 3 2-2L20 20M8.5 9.5v.01',
        plus: 'M12 5v14M5 12h14',
      }
      return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('path', { d: paths[name], fill: 'none', stroke: 'currentColor', strokeWidth: 1.65,
          strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function Activity({ dotId, activityId, onSelectActivity, onActivitiesChanged, onClose }) {
      const [data, setData] = React.useState(null)
      const [activities, setActivities] = React.useState([])
      const [failed, setFailed] = React.useState(false)
      const [filter, setFilter] = React.useState('all')
      const [rename, setRename] = React.useState('')
      const [editing, setEditing] = React.useState(false)
      const [confirmDelete, setConfirmDelete] = React.useState(false)
      const [newOpen, setNewOpen] = React.useState(false)
      const [newTitle, setNewTitle] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')
      const renamedFor = React.useRef('')
      React.useEffect(() => {
        let disposed = false
        let timer
        async function refresh() {
          try {
            const result = await api('/activity?dotId=' + encodeURIComponent(dotId)
              + (activityId && activityId !== 'all' ? '&activityId=' + encodeURIComponent(activityId) : ''))
            if (!disposed) {
              setData(result)
              setFailed(false)
              if (Array.isArray(result.activities)) setActivities(result.activities)
            }
          } catch { if (!disposed) setFailed(true) }
          if (!disposed) timer = setTimeout(refresh, 5000)
        }
        void refresh()
        return () => { disposed = true; clearTimeout(timer) }
      }, [dotId, activityId])
      React.useEffect(() => {
        setConfirmDelete(false)
        if (renamedFor.current === activityId) return
        const current = activities.find(item => item.id === activityId)
        if (!current) return
        renamedFor.current = activityId
        setRename(current.title)
      }, [activityId, activities])
      const run = async action => {
        if (busy) return
        setBusy(true)
        setNote('')
        try {
          await action()
          onActivitiesChanged?.()
        } catch (error) { setNote(error.message) }
        finally { setBusy(false) }
      }
      const createActivity = () => run(async () => {
        const title = newTitle.trim()
        if (!title) return
        const result = await api('/activities/save', { dotId, title })
        setActivities(result.activities)
        setNewTitle('')
        setNewOpen(false)
        renamedFor.current = ''
        onActivitiesChanged?.(result.activities)
        if (result.activity?.id) onSelectActivity?.(result.activity.id)
      })
      const renameCurrent = () => run(async () => {
        const result = await api('/activities/save', { dotId, id: activityId, title: rename })
        setActivities(result.activities)
        setEditing(false)
        onActivitiesChanged?.(result.activities)
      })
      const removeCurrent = () => run(async () => {
        const result = await api('/activities/delete', { dotId, id: activityId })
        const next = result.activities.find(item => item.id !== activityId)
        setActivities(result.activities)
        setEditing(false)
        setConfirmDelete(false)
        renamedFor.current = ''
        onActivitiesChanged?.(result.activities)
        onSelectActivity?.(result.activeActivityId || next?.id || '')
      })
      const currentActivity = activityId && activityId !== 'all' ? activities.find(item => item.id === activityId) : null
      const activityTitleOf = id => activities.find(item => item.id === id)?.title || ''
      const date = time => new Date(time).toLocaleDateString('zh-CN', { timeZone: data?.timeZone })
      const statuses = { completed: '已完成', running: '执行中', blocked: '等待输入', aborted: '已停止', error: '失败', interrupted: '已中断' }
      const stepStatus = { pending: '待做', in_progress: '进行中', completed: '完成', running: '进行中', done: '完成', error: '失败', interrupted: '中断' }
      const statusGlyph = (status, scheduled) => {
        if (scheduled && status !== 'running' && status !== 'error') return '⏰'
        if (status === 'running') return '◉'
        if (status === 'blocked') return '!'
        if (status === 'completed') return '✓'
        if (status === 'error' || status === 'interrupted') return '×'
        return '·'
      }
      const isScheduled = item => item.source === 'routine' || (!item.source && item.title.startsWith('（定时任务）'))
      const allRows = data?.rows || []
      const countRunning = allRows.filter(item => item.status === 'running' || item.status === 'blocked').length
      const countScheduled = allRows.filter(isScheduled).length
      const countDone = allRows.filter(item => item.status === 'completed').length
      const rows = allRows.filter(item => {
        if (filter === 'running') return item.status === 'running' || item.status === 'blocked'
        if (filter === 'scheduled') return isScheduled(item)
        if (filter === 'done') return item.status === 'completed'
        return true
      })
      let day = ''
      return h('div', { className: 'dshbot-activity' },
        h('div', { className: 'dshbot-dialog-head' },
          h('div', { className: 'dshbot-act-head-title' },
            h('h2', null, '活动'),
            allRows.length > 0 && h('span', { className: 'dshbot-browser-pill' }, `${allRows.length}`)),
          h('div', { className: 'dshbot-act-head-actions' },
            h('button', {
              type: 'button', className: 'dshbot-ghost dshbot-act-new-btn',
              onClick: () => { setNewOpen(v => !v); setEditing(false) },
            }, newOpen ? '取消' : '+ 新建'),
            h('button', { className: 'dshbot-icon', title: '关闭活动', 'aria-label': '关闭活动', onClick: onClose }, h(Icon, { name: 'close' })))),
        h('div', { className: 'dshbot-activity-manage' },
          newOpen && h('form', {
            className: 'dshbot-activity-edit',
            onSubmit: event => { event.preventDefault(); void createActivity() },
          },
            h('input', {
              'aria-label': '新活动名称', value: newTitle, maxLength: 40, placeholder: '输入新活动名称…', autoFocus: true,
              onChange: event => setNewTitle(event.target.value),
            }),
            h('button', { type: 'submit', className: 'dshbot-primary', disabled: busy || !newTitle.trim() }, '创建')),
          activities.length > 0 && h('div', { className: 'dshbot-activity-bar' },
            h('div', { className: 'dshbot-activity-list', role: 'group', 'aria-label': '筛选活动' },
              h('button', {
                type: 'button',
                className: 'dshbot-activity-chip' + (!activityId || activityId === 'all' ? ' is-on' : ''),
                'aria-pressed': !activityId || activityId === 'all',
                onClick: () => { setFilter('all'); setEditing(false); setConfirmDelete(false); renamedFor.current = ''; onSelectActivity?.('all') },
              }, '全部'),
              activities.map(item => h('button', {
                key: item.id, type: 'button',
                className: 'dshbot-activity-chip' + (item.id === activityId ? ' is-on' : ''),
                'aria-pressed': item.id === activityId,
                onClick: () => { setFilter('all'); setEditing(false); setConfirmDelete(false); renamedFor.current = ''; onSelectActivity?.(item.id) },
              }, item.title))),
            currentActivity && h('button', {
              type: 'button', className: 'dshbot-ghost dshbot-act-edit-toggle',
              title: '管理当前活动', 'aria-expanded': editing,
              onClick: () => { setEditing(v => !v); setNewOpen(false); setConfirmDelete(false) },
            }, editing ? '收起' : '管理')),
          editing && currentActivity && h('form', {
            className: 'dshbot-activity-edit',
            onSubmit: event => { event.preventDefault(); void renameCurrent() },
          },
            h('input', {
              'aria-label': '当前活动名称', value: rename, maxLength: 40, placeholder: '活动名称',
              onChange: event => setRename(event.target.value),
            }),
            h('button', { type: 'submit', className: 'dshbot-ghost', disabled: busy || rename.trim() === '' }, '保存'),
            h('button', {
              type: 'button',
              className: confirmDelete ? 'dshbot-danger' : 'dshbot-ghost',
              disabled: busy,
              onClick: () => { if (confirmDelete) void removeCurrent(); else setConfirmDelete(true) },
            }, confirmDelete ? '确认删除' : '删除')),
          note && h('div', { className: 'dshbot-error', role: 'alert' }, note),
          activities.length === 0 && h('small', { className: 'dshbot-muted' },
            '点右上角「+ 新建」或直接发消息即可创建活动，不同活动之间上下文相互隔离。')),
        h('div', { className: 'dshbot-filters', role: 'group', 'aria-label': '筛选活动' },
          [
            ['all', '全部', allRows.length],
            ['running', '进行中', countRunning],
            ['scheduled', '定时', countScheduled],
            ['done', '已完成', countDone],
          ].map(([key, label, count]) =>
            h('button', { key, 'aria-pressed': filter === key, onClick: () => setFilter(key) },
              label, count > 0 && h('span', { className: 'dshbot-filter-count' }, count)))),
        failed && h('p', { className: 'dshbot-error', role: 'alert' }, '无法刷新，稍后自动重试'),
        !rows.length && !failed && h('p', { className: 'dshbot-empty dshbot-act-empty' }, data ? '当前筛选下暂无记录' : '正在加载…'),
        rows.map(item => {
          const stamp = date(item.at)
          const heading = day !== stamp
          day = stamp
          const scheduled = isScheduled(item)
          const title = (scheduled ? item.title.replace(/^（定时任务）\s*/, '') : item.title) || '会话'
          const status = statuses[item.status] ?? '未完成'
          const time = new Date(item.at).toLocaleTimeString('zh-CN', { timeZone: data?.timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
          const preview = (item.reply || item.tool || '').replace(/\[([^\]]+)\]\([^)]*(?:\)|$)/g, '$1')
            .replace(/(\*\*|\x60|^#{1,6} )/gm, '').replace(/\s+/g, ' ').trim()
          return h(React.Fragment, { key: item.id },
            heading && h('h3', null, stamp === date(Date.now()) ? '今天' : stamp),
            h('details', { className: 'dshbot-task-card', 'data-status': item.status },
              h('summary', null,
                h('span', { className: 'dshbot-task-tile', 'data-status': scheduled ? 'scheduled' : item.status, 'aria-hidden': 'true' },
                  statusGlyph(item.status, scheduled)),
                h('div', { className: 'dshbot-task-body' },
                  h('div', { className: 'dshbot-task-top' },
                    h('b', null, title),
                    h('time', null, time)),
                  h('span', { className: 'dshbot-task-sub' },
                    (!activityId || activityId === 'all') && activityTitleOf(item.activityId)
                      ? h('span', { className: 'dshbot-task-act' }, activityTitleOf(item.activityId))
                      : null,
                    status, scheduled && ' · 定时任务', item.steps ? ` · ${item.steps} 次调用` : '',
                    preview ? ` · ${preview}` : '')),
                h(Icon, { name: 'down' })),
              h('div', { className: 'dshbot-detail' },
                item.reply && h(SafeMarkdown, { text: item.reply }),
                item.error && h('div', { className: 'dshbot-error', role: 'alert' }, item.error),
                item.plan?.length > 0 && h('div', { className: 'dshbot-task-block' },
                  h('strong', null, '步骤计划'),
                  h('ol', { className: 'dshbot-plan' }, item.plan.map((step, index) => h('li', {
                    key: index, 'data-status': step.status,
                  }, h('span', null, step.content), h('em', null, stepStatus[step.status] ?? step.status))))),
                item.toolSteps?.length > 0 && h('div', { className: 'dshbot-task-block' },
                  h('strong', null, '执行记录'),
                  h('ol', { className: 'dshbot-steps' }, item.toolSteps.map((step, index) => h('li', {
                    key: index, 'data-status': step.status,
                  }, h('span', null, step.name), h('em', null, stepStatus[step.status] ?? step.status))))),
                h('small', null, item.steps ? item.steps + ' 次工具调用 · ' + item.tool : '未调用工具'))))
        }))
    }

    function Mailbox({ dot, onClose }) {
      const [mailbox, setMailbox] = React.useState(dot.mailbox || null)
      const [zone, setZone] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [note, setNote] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [to, setTo] = React.useState('')
      const [subject, setSubject] = React.useState('')
      const [text, setText] = React.useState('')
      const [inReplyTo, setInReplyTo] = React.useState('')
      const apply = result => {
        if (result.mailbox) setMailbox(result.mailbox)
        if (result.timeZone) setZone(result.timeZone)
      }
      React.useEffect(() => {
        let disposed = false
        api('/mailbox?dotId=' + dot.id).then(result => {
          if (!disposed) { apply(result); setFailure('') }
        }).catch(error => { if (!disposed) setFailure(error.message) })
        return () => { disposed = true }
      }, [dot.id])
      const run = async (action, done) => {
        if (busy) return
        setBusy(true)
        setNote('')
        setFailure('')
        try { done(await action()) }
        catch (error) { setFailure(error.message) }
        finally { setBusy(false) }
      }
      const send = () => run(
        () => api('/mailbox/send', { dotId: dot.id, to, subject, text, inReplyTo }),
        result => { apply(result); setNote('已发送'); setSubject(''); setText(''); setInReplyTo('') })
      const startReply = message => {
        const rawSubject = String(message.subject || '').trim()
        const nextSubject = /^(re:|回复[:：])/i.test(rawSubject) ? rawSubject : `Re: ${rawSubject || '(无主题)'}`
        setTo(message.from || '')
        setSubject(nextSubject)
        setInReplyTo(message.messageId || '')
        setFailure('')
        setNote('已填入回复对象，输入正文后发送')
      }
      const simulate = () => run(
        () => api('/mailbox/receive', {
          dotId: dot.id, from: 'friend@example.com', fromName: '测试发件人',
          subject: subject || '一封测试来信', text: text || '你好，这是投递到 Dot 独立邮箱的测试邮件。',
        }),
        result => { apply(result); setNote('已投递到对话') })
      const check = () => run(
        () => api('/mailbox/check', { dotId: dot.id }),
        result => { apply(result); setNote(result.delivered ? `收到 ${result.delivered} 封新邮件` : '没有新邮件') })
      const modes = { imap: 'IMAP 邮箱', domain: '自有域名', local: '本地虚拟邮箱' }
      const time = value => value
        ? new Date(value).toLocaleString('zh-CN', { timeZone: zone, hour12: false })
        : '尚未检查'
      return h('div', { className: 'dshbot-mail-panel' },
        h('div', { className: 'dshbot-dialog-head' }, h('h2', null, '独立邮箱'),
          h('button', { className: 'dshbot-icon', title: '关闭邮箱', onClick: onClose }, h(Icon, { name: 'close' }))),
        h('div', { className: 'dshbot-mail-address' },
          h('strong', null, mailbox?.address || '未配置'),
          h('small', null, mailbox ? modes[mailbox.mode] || mailbox.mode : '')),
        failure && h('p', { className: 'dshbot-error', role: 'alert' }, failure),
        note && h('p', { className: 'dshbot-muted' }, note),
        !mailbox?.enabled
          ? h('p', { className: 'dshbot-empty' }, '在 Dot 设置里启用独立邮箱后即可收发邮件。')
          : h(React.Fragment, null,
            h('div', { className: 'dshbot-status' },
              h('div', null, h('span', null, '未读'), h('strong', null, String(mailbox.unread))),
              h('div', null, h('span', null, '最近检查'), h('strong', null, time(mailbox.lastCheckAt))),
              mailbox.lastError ? h('div', null, h('span', null, '状态'), h('strong', null, mailbox.lastError)) : null),
            h('div', { className: 'dshbot-mail-actions' },
              h('button', { className: 'dshbot-ghost', disabled: busy, onClick: check }, '收信'),
              mailbox.mode === 'local' && h('button', { className: 'dshbot-ghost', disabled: busy, onClick: simulate }, '模拟来信')),
            h('div', { className: 'dshbot-mail-compose' },
              inReplyTo && h('div', { className: 'dshbot-mail-actions' },
                h('small', { className: 'dshbot-muted' }, '回复邮件：' + inReplyTo),
                h('button', { type: 'button', className: 'dshbot-ghost', onClick: () => setInReplyTo('') }, '取消回复关联')),
              h('input', { type: 'email', placeholder: '收件人', 'aria-label': '收件人', value: to, onChange: event => setTo(event.target.value) }),
              h('input', { placeholder: '主题', 'aria-label': '邮件主题', value: subject, onChange: event => setSubject(event.target.value) }),
              h('textarea', { rows: 3, placeholder: '正文', 'aria-label': '邮件正文', value: text, onChange: event => setText(event.target.value) }),
              h('button', { className: 'dshbot-primary', disabled: busy || to.trim() === '' || text.trim() === '', onClick: send }, '发送')),
            h('h3', { className: 'dshbot-mail-title' }, '最近邮件'),
            !mailbox.recent?.length && h('p', { className: 'dshbot-empty' }, '还没有邮件往来。'),
            mailbox.recent?.map(message => h('details', {
              key: message.id, className: 'dshbot-mail-item', 'data-direction': message.direction,
            }, h('summary', null,
              h('b', null, message.subject || '(无主题)'),
              h('small', null, (message.direction === 'in' ? message.from : message.to) || '未知地址')),
              h('p', null, message.text || '（无正文）'),
              h('div', { className: 'dshbot-mail-actions' },
                h('small', { className: 'dshbot-muted' }, (message.direction === 'in' ? '来信' : '已发送')
                  + ' · ' + new Date(message.at).toLocaleString('zh-CN', { timeZone: zone, hour12: false })),
                message.direction === 'in' && message.from && h('button', {
                  type: 'button', className: 'dshbot-ghost', disabled: busy, onClick: () => startReply(message),
                }, '回复'))))))
    }

    function LegacyBrowserScreen({ frame, busy, act }) {
      const click = event => {
        if (!frame.manual || busy) return
        const rect = event.currentTarget.getBoundingClientRect()
        const x = Math.floor((event.clientX - rect.left) * 1280 / rect.width)
        const y = Math.floor((event.clientY - rect.top) * 800 / rect.height)
        if (x >= 0 && y >= 0 && x < 1280 && y < 800) void act('click', { x, y })
      }
      return h('div', { className: 'dshbot-browser-viewport', dir: 'ltr' },
        h('img', {
          className: 'dshbot-browser-screen', alt: '云浏览器页面',
          src: 'data:image/jpeg;base64,' + frame.image, draggable: false,
          style: { cursor: frame.manual ? 'pointer' : 'default' }, onClick: click,
        }))
    }

    function CloudBrowserLegacy({ dot, onClose, embedded = false }) {
      const [frame, setFrame] = React.useState(null)
      const [error, setError] = React.useState('')
      const [address, setAddress] = React.useState('')
      const [entry, setEntry] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const queue = React.useRef(Promise.resolve())
      const lastDocument = React.useRef(null)
      const send = React.useCallback((action, args = {}) => {
        const execute = async () => {
          if (action !== 'frame') setBusy(true)
          try {
            const next = await api('/browser', { dotId: dot.id, action, ...args })
            setFrame(next)
            if (action !== 'frame') setError('')
            if (!next.manual || next.document !== lastDocument.current) setEntry('')
            if (next.document !== lastDocument.current) setAddress('')
            lastDocument.current = next.document
            return true
          } catch (failure) {
            setError(failure.message)
            return false
          } finally { setBusy(false) }
        }
        queue.current = queue.current.then(execute)
        return queue.current
      }, [dot.id])
      React.useEffect(() => { void send('open') }, [send])
      React.useEffect(() => {
        if (!frame?.image || busy) return
        let active = true
        let timer
        const poll = async () => {
          if (!document.hidden) await send('frame')
          if (active) timer = setTimeout(poll, 1200)
        }
        timer = setTimeout(poll, 1200)
        return () => { active = false; clearTimeout(timer) }
      }, [frame, busy, send])
      const act = (action, args) => send(action, { document: frame?.document, ...args })
      const button = (label, action, args, primary = false) => h('button', {
        key: label, type: 'button', className: primary ? 'dshbot-primary' : 'dshbot-ghost', disabled: busy,
        onClick: () => void act(action, args),
      }, label)
      const manual = frame?.manual === true
      const [addrFocused, setAddrFocused] = React.useState(false)
      React.useEffect(() => {
        if (!addrFocused && frame?.url) setAddress(frame.url)
      }, [frame?.url, addrFocused])
      const pillMode = manual ? 'human' : frame?.takeover ? 'waiting' : undefined
      const pillText = frame?.image ? (manual ? '你正在接管' : frame?.takeover ? '等待接管' : 'Dot 可操作') : frame?.closed ? '已休眠' : '连接中'
      const navBtn = (symbol, title, action) => h('button', {
        type: 'button', className: 'dshbot-ghost', title, 'aria-label': title,
        disabled: !manual || busy, onClick: () => void act(action),
      }, symbol)
      const goAddress = () => {
        const raw = address.trim()
        if (!raw) return
        void act('goto', { text: raw.includes('://') ? raw : 'https://' + raw })
      }
      return h('div', { className: 'dshbot-browser-panel dshbot-browser-legacy' },
        h('div', { className: 'dshbot-browser-head' },
          h('div', { className: 'dshbot-browser-title' },
            h('h2', null, '云浏览器'),
            h('span', { className: 'dshbot-browser-pill', 'data-mode': pillMode }, pillText)),
          h('div', { className: 'dshbot-browser-head-actions' },
            frame?.image
              ? button(manual ? (frame.takeover ? '交还并继续' : '交还给 Dot') : '我要接管',
                manual ? 'give' : 'take', { requestId: frame.takeover?.id }, true)
              : button('打开', 'open', undefined, true),
            frame?.image && !frame.takeover && button('休眠', 'close'),
            h('button', { className: 'dshbot-icon', title: '关闭云浏览器', 'aria-label': '关闭云浏览器', onClick: onClose }, h(Icon, { name: 'close' })))),
        frame?.image && h('form', {
          className: 'dshbot-browser-toolbar', dir: 'ltr',
          onSubmit: event => { event.preventDefault(); if (manual) goAddress() },
        },
          navBtn('←', '后退', 'back'),
          navBtn('→', '前进', 'forward'),
          navBtn('↻', '刷新', 'reload'),
          h('input', {
            type: 'text', className: 'dshbot-browser-address', dir: 'ltr',
            value: address, readOnly: !manual, disabled: busy,
            placeholder: '输入网址', 'aria-label': '网址栏',
            onFocus: () => setAddrFocused(true),
            onBlur: () => setAddrFocused(false),
            onChange: event => setAddress(event.target.value),
          }),
          manual && h('button', { type: 'submit', className: 'dshbot-ghost', disabled: busy || !address.trim() }, '前往')),
        frame?.tabList?.length > 1 && h('div', { className: 'dshbot-browser-tabs dshbot-legacy-pad' },
          h('select', {
            value: frame.tabList[frame.tab]?.id ?? '', disabled: !manual || busy, 'aria-label': '切换标签页',
            onChange: event => void act('tab', { tabId: event.target.value }),
          }, frame.tabList.map(({ id, host, title }, index) => h('option', { key: id, value: id },
            `${index + 1}/${frame.tabs} · ${host || '空白页'}${title ? ' · ' + title : ''}`)))),
        frame?.takeover && h('details', { className: 'dshbot-legacy-takeover' },
          h('summary', null,
            h('strong', null, 'Dot 等待操作'),
            h('span', null, frame.takeover.reason)),
          h('small', null, '请核对网址，在下方画面完成操作后点击「交还并继续」。不要把密码或验证码发到聊天里。')),
        error && h('div', { className: 'dshbot-error dshbot-legacy-pad', role: 'alert' }, error),
        frame?.image && h('div', { className: 'dshbot-legacy-stage' },
          h(LegacyBrowserScreen, { key: frame.document, frame, busy, act })),
        frame?.image && manual && h('div', { className: 'dshbot-legacy-foot' },
          h('div', { className: 'dshbot-legacy-keys' },
            button('↑ 上滚', 'scroll', { y: -530 }),
            button('↓ 下滚', 'scroll', { y: 530 }),
            ...['Tab', 'Backspace', 'Enter', 'Escape'].map(text => button(text === 'Escape' ? 'Esc' : text, 'key', { text }))),
          h('form', {
            className: 'dshbot-browser-form',
            onSubmit: async event => {
              event.preventDefault()
              if (entry && await act('type', { text: entry })) setEntry('')
            },
          },
            h('input', {
              type: 'password', autoComplete: 'off', autoCapitalize: 'off',
              value: entry, placeholder: '点选网页输入框后在这里输入文字', disabled: busy, 'aria-label': '输入网页文字',
              onChange: event => setEntry(event.target.value),
            }),
            h('button', { type: 'submit', className: 'dshbot-primary', disabled: busy || !entry }, '输入'))),
        frame?.image && !manual && h('small', { className: 'dshbot-browser-note dshbot-legacy-pad' },
          frame.takeover ? '点击右上角「我要接管」即可直接操作网页。' : '登录前请先接管；交还后 Dot 可访问已登录的网页。'))
    }

    const STREAM_ERROR_TEXT = {
      busy: '正在切换控制权，请稍候。',
      'not-controller': '控制权不在当前窗口。',
      'stale-epoch': '控制权已变化，请按最新状态重试。',
      'stale-document': '页面已变化，请核对当前画面。',
      'request-changed': '求助请求已更新，请核对最新画面。',
      paused: '控制已断开，任务已暂停；请重新获取控制权。',
      'browser-closed': '浏览器已关闭或休眠。',
      'bad-input': '输入无效，已忽略。',
      'bad-url': '只允许打开公网 http(s) 地址。',
      'too-many-messages': '连接尚未就绪，请稍后重试。',
      'too-large': '输入内容过长，已拒绝。',
    }

    const STREAM_NAMED_KEYS = {
      Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete',
      Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
      ArrowDown: 'ArrowDown', ArrowUp: 'ArrowUp', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
      CapsLock: 'CapsLock',
    }

    function streamErrorText(code, fallback) {
      return STREAM_ERROR_TEXT[code] || fallback || '浏览器流发生错误，请按最新状态重试。'
    }

    function CloudBrowserUnsupported({ dot, onClose, onEnlarge, enlarged }) {
      return h('div', { className: 'dshbot-browser-panel' },
        h('div', { className: 'dshbot-browser-head' },
          h('div', { className: 'dshbot-browser-title' }, h('h2', null, 'Dot 的浏览器'),
            h('span', { className: 'dshbot-browser-pill' }, '需要更新宿主')),
          h('div', { className: 'dshbot-browser-head-actions' },
            h('button', { type: 'button', className: 'dshbot-ghost', onClick: onEnlarge, title: enlarged ? '还原' : '放大' }, enlarged ? '还原' : '放大'),
            h('button', { type: 'button', className: 'dshbot-icon', title: '关闭云浏览器', 'aria-label': '关闭云浏览器', onClick: onClose }, h(Icon, { name: 'close' })))),
        h('div', { className: 'dshbot-browser-stage' },
          h('div', { className: 'dshbot-browser-overlay' },
            h('strong', null, '实时浏览器面板需要更新 DSH 宿主'),
            h('p', null, dot.browserTransportError || '当前 DSH 宿主不支持 WebSocket 升级，无法使用实时浏览器。不会回退为旧版 HTTP 操作。'),
            h('small', null, '更新后重新加载页面即可使用；Dot 的浏览器任务仍可在云端运行，不会因面板不可用而停止。'))))
    }

    function CloudBrowserStream({ dot, onClose, onEnlarge, enlarged, closeHandlerRef }) {
      const [status, setStatus] = React.useState('connecting')
      const [snapshot, setSnapshot] = React.useState(null)
      const [viewerId, setViewerId] = React.useState('')
      const [hasFrame, setHasFrame] = React.useState(false)
      const [address, setAddress] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [error, setError] = React.useState('')
      const [dialog, setDialog] = React.useState(null)
      const [busyGive, setBusyGive] = React.useState(false)
      const stageRef = React.useRef(null)
      const canvasRef = React.useRef(null)
      const textareaRef = React.useRef(null)
      const addressRef = React.useRef(null)
      const wsRef = React.useRef(null)
      const statusRef = React.useRef('connecting')
      const snapshotRef = React.useRef(null)
      const viewerRef = React.useRef('')
      const viewportRef = React.useRef({ width: 1280, height: 800 })
      const revisionRef = React.useRef(-1)
      const seqRef = React.useRef(0)
      const opRef = React.useRef(0)
      const hasFrameRef = React.useRef(false)
      const pressedKeysRef = React.useRef(new Set())
      const pressedButtonRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const pendingMoveRef = React.useRef(null)
      const pendingWheelRef = React.useRef(null)
      const moveRafRef = React.useRef(0)
      const decodeRef = React.useRef({ decoding: false, latest: null })
      const lastFrameSeqRef = React.useRef(0)
      const lastFrameKeyRef = React.useRef('')
      const pendingBitmapRef = React.useRef(null)
      const drawRafRef = React.useRef(0)
      const composingRef = React.useRef(false)
      const ignoreInputRef = React.useRef(false)
      const giveRef = React.useRef({ opId: '', next: null, timer: 0 })
      const sleepBusyRef = React.useRef(false)
      const callbacksRef = React.useRef({ onClose })
      callbacksRef.current = { onClose }
      const wheelHandlerRef = React.useRef(null)

      const setStatusBoth = (next) => {
        statusRef.current = next
        setStatus(next)
      }

      const currentIsController = () => {
        const state = snapshotRef.current
        return statusRef.current === 'live' && state?.mode === 'human' && state.controllerId === viewerRef.current
      }

      const clearLocalInputs = () => {
        pressedKeysRef.current.clear()
        pressedButtonRef.current = null
        dragRef.current = null
        pendingMoveRef.current = null
        pendingWheelRef.current = null
        if (moveRafRef.current) {
          cancelAnimationFrame(moveRafRef.current)
          moveRafRef.current = 0
        }
      }

      const paintBlack = () => {
        const canvas = canvasRef.current
        if (!canvas) return
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.save()
          ctx.setTransform(1, 0, 0, 1, 0, 0)
          ctx.fillStyle = '#000'
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          ctx.restore()
        }
      }

      const resetFrame = () => {
        lastFrameSeqRef.current = 0
        lastFrameKeyRef.current = ''
        decodeRef.current.latest = null
        if (pendingBitmapRef.current) {
          try { pendingBitmapRef.current.close() } catch { /* ignore */ }
          pendingBitmapRef.current = null
        }
        if (drawRafRef.current) {
          cancelAnimationFrame(drawRafRef.current)
          drawRafRef.current = 0
        }
        hasFrameRef.current = false
        setHasFrame(false)
        paintBlack()
      }

      const drawBitmap = (bitmap) => {
        const canvas = canvasRef.current
        if (!canvas) {
          try { bitmap.close() } catch { /* ignore */ }
          return
        }
        const rect = canvas.getBoundingClientRect()
        const cssW = Math.max(1, Math.round(rect.width))
        const cssH = Math.max(1, Math.round(rect.height))
        const dpr = Math.max(1, window.devicePixelRatio || 1)
        const pixelW = Math.round(cssW * dpr)
        const pixelH = Math.round(cssH * dpr)
        if (canvas.width !== pixelW || canvas.height !== pixelH) {
          canvas.width = pixelW
          canvas.height = pixelH
        }
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          try { bitmap.close() } catch { /* ignore */ }
          return
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, cssW, cssH)
        const viewport = viewportRef.current
        const scale = Math.min(cssW / viewport.width, cssH / viewport.height)
        const width = viewport.width * scale
        const height = viewport.height * scale
        const ox = (cssW - width) / 2
        const oy = (cssH - height) / 2
        try { ctx.drawImage(bitmap, ox, oy, width, height) } catch { /* ignore */ }
        try { bitmap.close() } catch { /* ignore */ }
        if (!hasFrameRef.current) {
          hasFrameRef.current = true
          setHasFrame(true)
        }
      }

      const scheduleDraw = (bitmap) => {
        if (pendingBitmapRef.current) {
          try { pendingBitmapRef.current.close() } catch { /* ignore */ }
        }
        pendingBitmapRef.current = bitmap
        if (drawRafRef.current) return
        drawRafRef.current = requestAnimationFrame(() => {
          drawRafRef.current = 0
          const next = pendingBitmapRef.current
          pendingBitmapRef.current = null
          if (next) drawBitmap(next)
        })
      }

      const pumpDecode = () => {
        const queue = decodeRef.current
        if (queue.decoding || !queue.latest) return
        const item = queue.latest
        queue.latest = null
        queue.decoding = true
        void (async () => {
          let bitmap = null
          try {
            bitmap = await createImageBitmap(new Blob([item.jpeg], { type: 'image/jpeg' }))
          } catch { /* a corrupt/old frame is dropped */ }
          queue.decoding = false
          const current = snapshotRef.current
          if (bitmap) {
            if (current && current.document === item.document && current.epoch === item.epoch) scheduleDraw(bitmap)
            else {
              try { bitmap.close() } catch { /* ignore */ }
            }
          }
          if (queue.latest) pumpDecode()
        })()
      }

      const acceptFrame = (buffer) => {
        if (!(buffer instanceof ArrayBuffer) || buffer.byteLength <= 16) return
        const view = new DataView(buffer)
        const documentId = view.getUint32(0, false)
        const epoch = view.getUint32(4, false)
        const frameSeq = view.getUint32(8, false)
        const current = snapshotRef.current
        if (!current || current.document !== documentId || current.epoch !== epoch) return
        const key = String(documentId) + ':' + String(epoch)
        if (key !== lastFrameKeyRef.current) {
          lastFrameKeyRef.current = key
          lastFrameSeqRef.current = 0
        }
        if (frameSeq <= lastFrameSeqRef.current && lastFrameSeqRef.current !== 0) return
        lastFrameSeqRef.current = frameSeq
        const jpeg = new Uint8Array(buffer, 16)
        decodeRef.current.latest = { jpeg, document: documentId, epoch }
        pumpDecode()
      }

      const sendMessage = (message) => {
        const ws = wsRef.current
        if (!ws || ws.readyState !== 1) return false
        try {
          ws.send(JSON.stringify(message))
          return true
        } catch {
          return false
        }
      }

      const sendInputEvent = (event) => {
        const state = snapshotRef.current
        if (!currentIsController() || !state || !hasFrameRef.current) return false
        if (!Number.isInteger(state.document) || !Number.isInteger(state.epoch)) return false
        const seq = seqRef.current + 1
        seqRef.current = seq
        const sent = sendMessage({ type: 'input', seq, epoch: state.epoch, document: state.document, event })
        if (!sent) seqRef.current = seq - 1
        return sent
      }

      const flushPendingInputs = () => {
        if (moveRafRef.current) {
          cancelAnimationFrame(moveRafRef.current)
          moveRafRef.current = 0
        }
        const move = pendingMoveRef.current
        const wheel = pendingWheelRef.current
        pendingMoveRef.current = null
        pendingWheelRef.current = null
        if (!currentIsController()) return
        if (move) sendInputEvent({ type: 'mouse', action: 'move', x: move.x, y: move.y })
        if (wheel) sendInputEvent({ type: 'wheel', x: wheel.x, y: wheel.y, deltaX: wheel.dx, deltaY: wheel.dy })
      }

      const scheduleMoveFlush = () => {
        if (moveRafRef.current) return
        moveRafRef.current = requestAnimationFrame(() => {
          moveRafRef.current = 0
          flushPendingInputs()
        })
      }

      const queueMove = (x, y) => {
        pendingMoveRef.current = { x, y }
        scheduleMoveFlush()
      }

      const queueWheel = (x, y, dx, dy) => {
        const previous = pendingWheelRef.current
        pendingWheelRef.current = {
          x, y,
          dx: Math.max(-1200, Math.min(1200, (previous?.dx ?? 0) + (Number(dx) || 0))),
          dy: Math.max(-1200, Math.min(1200, (previous?.dy ?? 0) + (Number(dy) || 0))),
        }
        scheduleMoveFlush()
      }

      const releaseInputs = () => {
        if (currentIsController()) {
          flushPendingInputs()
          for (const key of [...pressedKeysRef.current]) {
            sendInputEvent({ type: 'key', action: 'up', key })
          }
          const button = pressedButtonRef.current
          if (button) sendInputEvent({ type: 'mouse', action: 'up', x: button.x, y: button.y, button: button.button })
        }
        clearLocalInputs()
      }

      const finishGiveClose = () => {
        const pending = giveRef.current
        if (!pending.next) return false
        clearTimeout(pending.timer)
        giveRef.current = { opId: '', next: null, timer: 0 }
        setBusyGive(false)
        const next = pending.next
        callbacksRef.current.onClose(next)
        return true
      }

      const updateSnapshot = (raw) => {
        if (!raw) return
        const next = { ...raw }
        if (!next.viewport) next.viewport = viewportRef.current
        if (!Number.isInteger(next.revision)) next.revision = Math.max(0, revisionRef.current + 1)
        if (next.revision < revisionRef.current) return
        revisionRef.current = next.revision
        const previous = snapshotRef.current
        viewportRef.current = next.viewport
        snapshotRef.current = next
        setSnapshot(next)
        if (next.url !== previous?.url && addressRef.current !== document.activeElement) setAddress(next.url || '')
        if (previous && (previous.document !== next.document || previous.epoch !== next.epoch)) {
          seqRef.current = 0
          resetFrame()
          clearLocalInputs()
        }
        if (next.mode !== 'human' || next.controllerId !== viewerRef.current) {
          clearLocalInputs()
        }
        if (giveRef.current.next && next.mode === 'agent' && !next.controllerId) finishGiveClose()
      }

      const pointFromEvent = (event) => {
        const canvas = canvasRef.current
        if (!canvas) return null
        const rect = canvas.getBoundingClientRect()
        const viewport = viewportRef.current
        if (!(rect.width > 0 && rect.height > 0)) return null
        const u = event.clientX - rect.left
        const v = event.clientY - rect.top
        const scale = Math.min(rect.width / viewport.width, rect.height / viewport.height)
        if (!(scale > 0)) return null
        const ox = (rect.width - viewport.width * scale) / 2
        const oy = (rect.height - viewport.height * scale) / 2
        const x = Math.floor((u - ox) / scale)
        const y = Math.floor((v - oy) / scale)
        if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return null
        return { x, y }
      }

      const sendText = (text) => {
        if (!text || typeof text !== 'string') return
        const trimmed = text.slice(0, 4000)
        if (!trimmed) return
        flushPendingInputs()
        sendInputEvent({ type: 'text', text: trimmed })
      }

      const takeControl = () => {
        const state = snapshotRef.current
        if (!state || statusRef.current !== 'live') return
        const opId = 't' + (++opRef.current)
        const sent = sendMessage({
          type: 'take', opId, epoch: state.epoch, document: state.document,
          ...(state.takeover?.id ? { requestId: state.takeover.id } : {}),
        })
        setNotice(sent ? '正在切换控制权…' : '连接已断开，正在重连。')
        setError('')
      }

      const giveControl = (next = null) => {
        const state = snapshotRef.current
        if (!state || statusRef.current !== 'live' || !currentIsController()) return
        releaseInputs()
        const opId = 'g' + (++opRef.current)
        const sent = sendMessage({
          type: 'give', opId, epoch: state.epoch, document: state.document, lastSeq: seqRef.current,
          ...(state.takeover?.id ? { requestId: state.takeover.id } : {}),
        })
        if (!sent) {
          setError('连接已断开，交还未发送；请重连后再试。')
          return
        }
        setError('')
        if (next) {
          giveRef.current = { opId, next, timer: 0 }
          giveRef.current.timer = setTimeout(() => {
            if (giveRef.current.opId !== opId || !giveRef.current.next) return
            giveRef.current = { opId: '', next: null, timer: 0 }
            setBusyGive(false)
            setNotice('交还尚未确认，面板保持打开；请核对最新状态后再试。')
          }, 10_000)
          setBusyGive(true)
        } else {
          setNotice('正在交还给 Dot…')
        }
      }

      const requestClose = (next = null) => {
        if (currentIsController()) {
          setDialog({ kind: 'close', next })
          return
        }
        callbacksRef.current.onClose(next)
      }

      const pauseAndClose = async (next = null, stopTask = false) => {
        if (sleepBusyRef.current) return
        sleepBusyRef.current = true
        setDialog(null)
        setError('')
        try {
          if (stopTask) await api('/stop', { dotId: dot.id }).catch(() => {})
          await api('/browser/sleep', { dotId: dot.id, force: stopTask === true })
          callbacksRef.current.onClose(next)
        } catch (failure) {
          setError(failure.message)
        } finally {
          sleepBusyRef.current = false
        }
      }

      const changeAddress = (url) => {
        const value = String(url ?? '').trim()
        if (value === '') return
        flushPendingInputs()
        sendInputEvent({ type: 'navigate', text: value.includes('://') ? value : 'https://' + value })
        setAddress(value)
      }

      React.useEffect(() => {
        if (!closeHandlerRef) return undefined
        closeHandlerRef.current = (next) => requestClose(next)
        return () => {
          if (closeHandlerRef.current) closeHandlerRef.current = null
        }
      })

      // Reconnect subscription on visibility changes; keep heartbeats alive.
      React.useEffect(() => {
        const onVisibility = () => {
          if (wsRef.current?.readyState === 1 && snapshotRef.current) {
            sendMessage({ type: 'subscribe', frames: !document.hidden })
          }
          if (document.hidden) clearLocalInputs()
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => document.removeEventListener('visibilitychange', onVisibility)
      }, [dot.id])

      React.useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return undefined
        let disposed = false
        const resize = () => {
          if (disposed) return
          const rect = canvas.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return
          const dpr = Math.max(1, window.devicePixelRatio || 1)
          const width = Math.round(rect.width * dpr)
          const height = Math.round(rect.height * dpr)
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width
            canvas.height = height
          }
          if (!hasFrameRef.current) paintBlack()
        }
        resize()
        let observer
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(resize)
          observer.observe(canvas)
        }
        window.addEventListener('resize', resize)
        return () => {
          disposed = true
          observer?.disconnect()
          window.removeEventListener('resize', resize)
        }
      }, [dot.id])

      React.useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return undefined
        const listener = (event) => wheelHandlerRef.current?.(event)
        canvas.addEventListener('wheel', listener, { passive: false })
        return () => canvas.removeEventListener('wheel', listener)
      }, [dot.id])

      React.useEffect(() => {
        let disposed = false
        let ws = null
        let retryTimer = 0
        let attempt = 0
        wsRef.current = null
        if (moveRafRef.current) cancelAnimationFrame(moveRafRef.current)
        if (drawRafRef.current) cancelAnimationFrame(drawRafRef.current)
        clearTimeout(giveRef.current.timer)
        giveRef.current = { opId: '', next: null, timer: 0 }
        setBusyGive(false)
        revisionRef.current = -1
        viewerRef.current = ''
        setViewerId('')
        snapshotRef.current = null
        setSnapshot(null)
        setAddress('')
        setNotice('')
        setError('')
        resetFrame()
        clearLocalInputs()
        seqRef.current = 0
        opRef.current = 0

        const finishSocket = (code, reason) => {
          if (disposed) return
          wsRef.current = null
          clearLocalInputs()
          clearTimeout(giveRef.current.timer)
          if (giveRef.current.next) {
            giveRef.current = { opId: '', next: null, timer: 0 }
            setBusyGive(false)
            setNotice('交还未确认，面板保持打开；请重连后重试。')
          }
          if (code === 1008 || code === 1009 || code === 4401) {
            setStatusBoth('stopped')
            setError('登录或权限已失效，实时浏览器已停止重连。')
            return
          }
          setStatusBoth('reconnecting')
          const waitAndRetry = async () => {
            if (disposed) return
            let stop = false
            try {
              const response = await fetch('/dshbot-api/state', { cache: 'no-store', signal: AbortSignal.timeout?.(8000) })
              if (response.status === 401 || response.status === 403) stop = true
            } catch { /* network outage: keep retrying */ }
            if (disposed) return
            if (stop) {
              setStatusBoth('stopped')
              setError('登录或权限已失效，实时浏览器已停止重连。')
              return
            }
            const base = [500, 1000, 2000, 4000, 8000][Math.min(attempt, 4)]
            attempt += 1
            const delay = Math.round(base * (0.75 + Math.random() * 0.5))
            retryTimer = setTimeout(connect, delay)
          }
          void waitAndRetry()
        }

        const handleJson = (message) => {
          if (!message || typeof message !== 'object') return
          if (message.type === 'hello') {
            if (message.v !== undefined && message.v !== 2) {
              setError('浏览器流协议版本不匹配，请更新本地插件的宿主。')
              setStatusBoth('stopped')
              try { ws?.close(1002, 'protocol mismatch') } catch { /* ignore */ }
              return
            }
            viewerRef.current = typeof message.viewerId === 'string' ? message.viewerId : ''
            setViewerId(viewerRef.current)
            revisionRef.current = -1
            const initial = { ...message, revision: 0 }
            updateSnapshot(initial)
            if (document.hidden) sendMessage({ type: 'subscribe', frames: false })
            return
          }
          if (message.type === 'state') {
            updateSnapshot(message)
            return
          }
          if (message.type === 'ping') {
            sendMessage({ type: 'pong', nonce: message.nonce })
            return
          }
          if (message.type === 'pong') return
          if (message.type === 'ack') {
            if (message.opId && message.opId === giveRef.current.opId && giveRef.current.next) finishGiveClose()
            if (message.mode === 'agent' && !message.controllerId && giveRef.current.next) finishGiveClose()
            return
          }
          if (message.type === 'error') {
            if (message.state) updateSnapshot({ ...message.state, revision: revisionRef.current + 1 })
            const text = streamErrorText(message.code, message.message)
            if (message.code === 'request-changed' || message.code === 'stale-document' || message.code === 'stale-epoch') {
              setNotice(text)
            } else {
              setError(text)
            }
            if (giveRef.current.opId && message.opId === giveRef.current.opId) {
              clearTimeout(giveRef.current.timer)
              giveRef.current = { opId: '', next: null, timer: 0 }
              setBusyGive(false)
            }
          }
        }

        const connect = () => {
          if (disposed) return
          clearTimeout(retryTimer)
          retryTimer = 0
          setStatusBoth(attempt === 0 ? 'connecting' : 'reconnecting')
          setError('')
          setNotice('')
          const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
          const url = protocol + '//' + window.location.host + '/dshbot-api/browser/stream?dotId=' + encodeURIComponent(dot.id)
          let socket
          try {
            socket = new WebSocket(url)
          } catch {
            attempt += 1
            retryTimer = setTimeout(connect, [500, 1000, 2000, 4000, 8000][Math.min(attempt - 1, 4)])
            return
          }
          socket.binaryType = 'arraybuffer'
          wsRef.current = socket
          ws = socket
          const opened = { value: false }
          socket.onopen = () => {
            if (disposed || wsRef.current !== socket) return
            attempt = 0
            setStatusBoth('live')
          }
          socket.onmessage = (event) => {
            if (disposed || wsRef.current !== socket) return
            if (typeof event.data === 'string') {
              let message
              try { message = JSON.parse(event.data) } catch { return }
              handleJson(message)
            } else if (event.data instanceof ArrayBuffer) {
              acceptFrame(event.data)
            }
          }
          socket.onerror = () => { /* close follows; retry logic lives there */ }
          socket.onclose = (event) => {
            if (disposed || wsRef.current !== socket) return
            finishSocket(event.code, event.reason)
          }
        }
        ws = wsRef.current
        connect()
        return () => {
          disposed = true
          clearTimeout(retryTimer)
          const socket = wsRef.current
          wsRef.current = null
          if (socket) {
            try { socket.onmessage = null; socket.onclose = null; socket.onerror = null; socket.onopen = null; socket.close(1000, 'panel closed') } catch { /* ignore */ }
          }
          clearTimeout(giveRef.current.timer)
          giveRef.current = { opId: '', next: null, timer: 0 }
          if (moveRafRef.current) cancelAnimationFrame(moveRafRef.current)
          if (drawRafRef.current) cancelAnimationFrame(drawRafRef.current)
          if (pendingBitmapRef.current) {
            try { pendingBitmapRef.current.close() } catch { /* ignore */ }
            pendingBitmapRef.current = null
          }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [dot.id])

      const state = snapshot
      const controller = currentIsController()
      const live = status === 'live'
      const mode = state?.mode || 'agent'
      const takeover = state?.takeover ?? null
      const preparing = state?.mode === 'pausing'
      const otherController = mode === 'human' && state?.controllerId && !controller
      const controlLabel = !live
        ? (status === 'stopped' ? '已停止重连' : '已断线 · 重连中…')
        : mode === 'human'
          ? (controller ? '你正在控制' : '其他窗口正在控制 · 仅观看')
          : mode === 'pausing'
            ? '正在切换控制权…'
            : mode === 'waiting'
              ? 'Dot 正在等待你操作'
              : mode === 'paused'
                ? '控制已断开，任务已暂停'
                : 'Dot 当前拥有控制权'
      const pill = !live
        ? (status === 'stopped' ? '已停止' : '重连中')
        : mode === 'human'
          ? (controller ? '你在控制' : '仅观看')
          : mode === 'agent' ? 'Dot 可操作' : mode === 'waiting' ? '等待你操作' : mode === 'paused' ? '已暂停' : '切换中'
      const overlayText = status === 'stopped'
        ? '实时浏览器已停止：' + (error || '请刷新页面后重试。')
        : status === 'reconnecting'
          ? '画面已断开，正在重连…'
          : state ? '正在等待当前页面的画面…' : '正在连接云端浏览器…'
      const canCapture = controller && live && hasFrame
      const canNavigate = canCapture
      const addressInput = h('input', {
        ref: addressRef, className: 'dshbot-browser-address', dir: 'ltr', value: address,
        readOnly: !canNavigate, spellCheck: false, autoComplete: 'off', 'aria-label': '网页地址',
        onChange: event => setAddress(event.target.value),
        onKeyDown: event => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          if (canNavigate) changeAddress(address)
        },
      })
      const takeDisabled = !live || !state || mode === 'human' || preparing
      const takeLabel = mode === 'paused' ? '重新获取控制权' : mode === 'waiting' ? '接管并处理' : '获取控制权'
      const giveLabel = takeover ? '交还并继续任务' : '交还给 Dot'
      const sleepAvailable = live && !takeover && !controller
      const stateActions = []
      if (!live && status !== 'stopped') {
        // Reconnect is automatic; the control bar only reports it.
      } else if (mode === 'human' && controller) {
        stateActions.push(h('button', {
          key: 'give', type: 'button', className: 'dshbot-primary', disabled: busyGive || !controller,
          onClick: () => giveControl(null),
        }, busyGive ? '正在交还…' : giveLabel))
      } else if (mode !== 'human' && !preparing && state) {
        stateActions.push(h('button', {
          key: 'take', type: 'button', className: 'dshbot-primary', disabled: takeDisabled,
          onClick: takeControl,
        }, takeLabel))
      }
      if (sleepAvailable) {
        stateActions.push(h('button', {
          key: 'sleep', type: 'button', className: 'dshbot-ghost',
          onClick: () => void pauseAndClose(null),
        }, '休眠'))
      }
      const closeDialog = dialog && h('div', { className: 'dshbot-browser-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '关闭浏览器' },
        h('strong', null, '你正在控制浏览器'),
        h('p', null, '关闭前请选择如何处理控制权，隐藏或失焦不会自动确认。'),
        h('div', { className: 'dshbot-browser-dialog-actions' },
          h('button', { type: 'button', className: 'dshbot-primary', disabled: busyGive, onClick: () => {
            const next = dialog.next
            setDialog(null)
            if (currentIsController()) giveControl(next)
            else callbacksRef.current.onClose(next)
          } }, '交还并关闭'),
          h('button', { type: 'button', className: 'dshbot-ghost', disabled: busyGive, onClick: () => void pauseAndClose(dialog.next, true) }, '暂停并关闭'),
          h('button', { type: 'button', className: 'dshbot-ghost', onClick: () => setDialog(null) }, '取消')))
      const stageHandlers = {
        onPointerDown: event => {
          if (!canCapture) return
          const point = pointFromEvent(event)
          if (!point) return
          event.preventDefault()
          try { textareaRef.current?.focus({ preventScroll: true }) } catch { /* older browsers */ }
          flushPendingInputs()
          dragRef.current = {
            pointerId: event.pointerId, button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
            startX: point.x, startY: point.y, lastX: point.x, lastY: point.y, dragging: false,
          }
          try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
        },
        onPointerMove: event => {
          if (!canCapture) return
          const point = pointFromEvent(event)
          if (!point) return
          const drag = dragRef.current
          if (drag && drag.pointerId === event.pointerId) {
            drag.lastX = point.x
            drag.lastY = point.y
            if (!drag.dragging && (Math.abs(point.x - drag.startX) > 3 || Math.abs(point.y - drag.startY) > 3)) {
              drag.dragging = true
              flushPendingInputs()
              sendInputEvent({ type: 'mouse', action: 'down', x: drag.startX, y: drag.startY, button: drag.button })
              pressedButtonRef.current = { button: drag.button, x: point.x, y: point.y }
            }
            if (drag.dragging) queueMove(point.x, point.y)
            return
          }
          queueMove(point.x, point.y)
        },
        onPointerUp: event => {
          const drag = dragRef.current
          if (!drag || drag.pointerId !== event.pointerId) return
          const point = pointFromEvent(event) || { x: drag.lastX, y: drag.lastY }
          dragRef.current = null
          try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* ignore */ }
          if (!canCapture) return
          flushPendingInputs()
          if (drag.dragging) {
            pressedButtonRef.current = null
            sendInputEvent({ type: 'mouse', action: 'up', x: point.x, y: point.y, button: drag.button })
          } else {
            sendInputEvent({ type: 'click', x: point.x, y: point.y, button: drag.button })
          }
        },
        onPointerCancel: event => {
          const drag = dragRef.current
          if (!drag || drag.pointerId !== event.pointerId) return
          dragRef.current = null
          try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* ignore */ }
          if (canCapture && drag.dragging && pressedButtonRef.current) {
            flushPendingInputs()
            sendInputEvent({ type: 'mouse', action: 'up', x: drag.lastX, y: drag.lastY, button: drag.button })
          }
          pressedButtonRef.current = null
        },
        onContextMenu: event => event.preventDefault(),
      }
      wheelHandlerRef.current = event => {
        if (!canCapture) return
        const point = pointFromEvent(event)
        if (!point) return
        event.preventDefault()
        const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1
        queueWheel(point.x, point.y, event.deltaX * factor, event.deltaY * factor)
      }
      const keyTokenFor = (event) => {
        if (STREAM_NAMED_KEYS[event.key]) return STREAM_NAMED_KEYS[event.key]
        if (/^F([1-9]|1[0-2])$/.test(event.key)) return event.key
        if (/^[A-Za-z0-9]$/.test(event.key)) return event.key.toLowerCase()
        return ''
      }
      const modifierKeys = (event) => {
        const list = []
        if (event.ctrlKey) list.push('Control')
        if (event.altKey) list.push('Alt')
        if (event.metaKey) list.push('Meta')
        if (event.shiftKey && event.key !== ' ') list.push('Shift')
        if (event.shiftKey && event.key === ' ') list.push('Shift')
        return list
      }
      const onKeyDown = event => {
        if (!canCapture) return
        if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return
        const token = keyTokenFor(event)
        const mods = modifierKeys(event)
        const isPaste = (event.ctrlKey || event.metaKey) && token === 'v'
        if (isPaste) return
        if (mods.length > 0) {
          if (!token) return
          if (mods.length === 1 && mods[0] === 'Shift' && /^[a-z0-9]$/.test(token)) return
          event.preventDefault()
          if (event.key === 'Escape') event.stopPropagation()
          flushPendingInputs()
          for (const mod of mods) sendInputEvent({ type: 'key', action: 'down', key: mod })
          sendInputEvent({ type: 'key', action: 'down', key: token })
          sendInputEvent({ type: 'key', action: 'up', key: token })
          for (const mod of [...mods].reverse()) sendInputEvent({ type: 'key', action: 'up', key: mod })
          return
        }
        if (!token) return
        if (token === 'Space') return
        event.preventDefault()
        if (event.key === 'Escape') event.stopPropagation()
        if (event.repeat) return
        pressedKeysRef.current.add(token)
        flushPendingInputs()
        sendInputEvent({ type: 'key', action: 'down', key: token })
      }
      const onKeyUp = event => {
        if (!canCapture) return
        const token = keyTokenFor(event)
        if (!token || !pressedKeysRef.current.has(token)) return
        event.preventDefault()
        if (event.key === 'Escape') event.stopPropagation()
        pressedKeysRef.current.delete(token)
        flushPendingInputs()
        sendInputEvent({ type: 'key', action: 'up', key: token })
      }
      const onTextareaInput = event => {
        if (composingRef.current) return
        if (ignoreInputRef.current) {
          ignoreInputRef.current = false
          event.currentTarget.value = ''
          return
        }
        const text = typeof event.data === 'string' ? event.data : event.currentTarget.value
        event.currentTarget.value = ''
        if (text) sendText(text)
      }
      const onTextareaBlur = () => { releaseInputs() }
      const onPaste = event => {
        if (!canCapture) return
        event.preventDefault()
        const text = event.clipboardData?.getData('text/plain') ?? ''
        if (text) {
          flushPendingInputs()
          sendText(text.slice(0, 4000))
        }
      }

      return h('div', { className: 'dshbot-browser-panel dshbot-browser-stream' },
        h('div', { className: 'dshbot-browser-head' },
          h('div', { className: 'dshbot-browser-title' },
            h('h2', null, 'Dot 的浏览器'),
            h('span', { className: 'dshbot-browser-pill', 'data-mode': mode }, pill)),
          h('div', { className: 'dshbot-browser-head-actions' },
            h('button', { type: 'button', className: 'dshbot-ghost', onClick: onEnlarge, title: enlarged ? '还原' : '放大' }, enlarged ? '还原' : '放大'),
            h('button', { type: 'button', className: 'dshbot-ghost', onClick: () => { const el = stageRef.current; if (!el) return; if (document.fullscreenElement) document.exitFullscreen?.(); else el.requestFullscreen?.() }, title: '全屏' }, '全屏'),
             h('button', { type: 'button', className: 'dshbot-icon', title: '关闭云浏览器', 'aria-label': '关闭云浏览器', onClick: () => requestClose() }, h(Icon, { name: 'close' })))),
        h('div', { className: 'dshbot-browser-toolbar', dir: 'ltr' },
          h('button', { type: 'button', className: 'dshbot-ghost', title: '后退', 'aria-label': '后退', disabled: !canNavigate, onClick: () => { flushPendingInputs(); sendInputEvent({ type: 'back' }) } }, '‹'),
          h('button', { type: 'button', className: 'dshbot-ghost', title: '前进', 'aria-label': '前进', disabled: !canNavigate, onClick: () => { flushPendingInputs(); sendInputEvent({ type: 'forward' }) } }, '›'),
          h('button', { type: 'button', className: 'dshbot-ghost', title: '刷新', 'aria-label': '刷新', disabled: !canNavigate, onClick: () => { flushPendingInputs(); sendInputEvent({ type: 'reload' }) } }, '↻'),
          addressInput),
        takeover && h('div', { className: 'dshbot-decision' },
          h('strong', null, controller ? '你正在处理 Dot 的求助' : 'Dot 正在等待你操作'),
          h('p', null, takeover.reason || '请核对页面并完成需要的操作。'),
          h('small', null, '请核对网址后操作；不要把密码或验证码发到聊天里。交还后 Dot 会重新读取页面再继续，交还本身不表示同意付款、删除或发送。')),
        error && h('div', { className: 'dshbot-error', role: 'alert' }, error),
        notice && !error && h('div', { className: 'dshbot-browser-notice', role: 'status' }, notice),
        dialog && h('div', { className: 'dshbot-browser-dialog-wrap', role: 'presentation' }, closeDialog),
        h('div', { className: 'dshbot-browser-stage', ref: stageRef, ...stageHandlers },
          h('canvas', {
            ref: canvasRef, className: 'dshbot-browser-canvas', 'aria-label': '云端浏览器实时画面',
            style: { cursor: canCapture ? 'default' : 'wait' },
          }),
          h('textarea', {
            ref: textareaRef, className: 'dshbot-browser-keys', 'aria-label': '远程页面键盘输入',
            autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
            onKeyDown, onKeyUp, onInput: onTextareaInput, onBlur: onTextareaBlur, onPaste,
            onCompositionStart: () => { composingRef.current = true },
            onCompositionEnd: event => {
              composingRef.current = false
              const text = event.data ?? ''
              if (text) {
                sendText(text)
                ignoreInputRef.current = true
                setTimeout(() => { ignoreInputRef.current = false }, 80)
              }
              event.currentTarget.value = ''
            },
          }),
          !hasFrame && h('div', { className: 'dshbot-browser-overlay' },
            h('strong', null, overlayText),
            h('small', null, live ? '画面到达前只能查看控制状态，不能输入。' : '会以 0.5、1、2、4、8 秒上限自动重连；鉴权失败会停止重试。'))),
        h('div', { className: 'dshbot-browser-control' },
          h('div', { className: 'dshbot-browser-state' },
            h('strong', null, controlLabel),
            h('small', null, live
              ? (controller ? '输入只发送给你正在控制的页面；失焦或交还会释放按下的键和鼠标。' : '你可以观看和控制权状态；只有控制者可以输入。')
              : (status === 'stopped' ? '请刷新页面或更新宿主后重试。' : '控制已断开，任务已暂停；重连后需要重新获取控制权。'))),
          h('div', { className: 'dshbot-browser-control-actions' }, stateActions)),
        h('small', { className: 'dshbot-browser-note' },
          takeover ? (controller ? '5 分钟无操作会自动交还；交还后 Dot 将重新读取页面再继续。' : '交还后 Dot 将在原任务中重新读取页面再继续。')
            : controller ? '接管期间 Dot 的浏览器工具暂停；5 分钟无操作会自动交还。'
              : '登录、验证码和敏感确认请在画面中完成；需要操作时先获取控制权。'))
    }

    function CloudBrowser({ dot, onClose, onEnlarge, enlarged, closeHandlerRef }) {
      const transport = dot.browserTransport
      if (transport === 'ws-v2') {
        return h(CloudBrowserStream, { dot, onClose, onEnlarge, enlarged, closeHandlerRef })
      }
      if (transport === 'upgrade-required') {
        return h(CloudBrowserUnsupported, { dot, onClose, onEnlarge, enlarged })
      }
      return h(CloudBrowserLegacy, { dot, onClose })
    }

    function DotSession({ dot, onSave, onInvalid, onReload }) {
      const [panel, setPanel] = React.useState('')
      const [prefs, setPrefs] = React.useState('')
      const [activities, setActivities] = React.useState(() => Array.isArray(dot.activities) ? dot.activities : [])
      const [activityId, setActivityId] = React.useState(() => {
        const list = Array.isArray(dot.activities) ? dot.activities : []
        return list.some(item => item.id === dot.activeActivityId)
          ? dot.activeActivityId : (list[0]?.id ?? '')
      })
      const [browserWidth, setBrowserWidth] = React.useState(55)
      const [browserMax, setBrowserMax] = React.useState(false)
      const [fontSize, setFontSize] = React.useState(dot.fontSize ?? null)
      const [fontBusy, setFontBusy] = React.useState(false)
      const manualSwitchAt = React.useRef(0)
      React.useEffect(() => {
        setActivities(Array.isArray(dot.activities) ? dot.activities : [])
      }, [dot.activities])
      React.useEffect(() => {
        const list = Array.isArray(dot.activities) ? dot.activities : []
        const valid = id => id === 'all' || list.some(item => item.id === id)
        if (!activityId) {
          setActivityId('all')
          return
        }
        if (!valid(activityId)) {
          setActivityId('all')
        }
      }, [dot.id, dot.activities, dot.activeActivityId])
      const chooseActivity = id => {
        manualSwitchAt.current = Date.now()
        setActivityId(id || 'all')
        if (id && id !== 'all') api('/activities/select', { dotId: dot.id, activityId: id }).catch(() => {})
      }
      // In unified long-conversation mode ('all'), keep the user in the single
      // continuous timeline instead of jerking them into a separate room.
      const followActivity = id => {
        if (activityId === 'all') return
        if (Date.now() - manualSwitchAt.current < 1500) return
        setActivityId(id || 'all')
      }
      const applyActivities = list => {
        if (Array.isArray(list)) setActivities(list)
        else void onReload?.()
      }
      React.useEffect(() => { setFontSize(dot.fontSize ?? null) }, [dot.fontSize])
      const changeFontSize = async delta => {
        if (fontBusy) return
        const host = Math.round(Number.parseFloat(getComputedStyle(document.body).getPropertyValue('--dsh-content-font-size')))
        const current = fontSize ?? (Number.isFinite(host) ? host : 14)
        const next = Math.max(10, Math.min(22, current + delta))
        if (next === current) return
        setFontBusy(true)
        try {
          const saved = await onSave({ id: dot.id, name: dot.name, fontSize: next })
          setFontSize(saved?.fontSize ?? next)
        } catch { /* keep the previous size when the save fails */ }
        finally { setFontBusy(false) }
      }
      const trigger = React.useRef(null)
      const sidebar = React.useRef(null)
      const browserCloseRef = React.useRef(null)
      const closePanel = (next) => {
        setPanel('')
        if (typeof next === 'function') next()
        trigger.current?.focus()
      }
      React.useLayoutEffect(() => {
        if (panel) sidebar.current?.focus()
      }, [panel])
      React.useEffect(() => {
        function escape(event) {
          if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
          if (panel === 'browser' && typeof browserCloseRef.current === 'function') {
            browserCloseRef.current()
            return
          }
          if (panel) closePanel()
        }
        document.addEventListener('keydown', escape)
        return () => document.removeEventListener('keydown', escape)
      }, [panel])
      const action = (name, label, click, expanded) => h('button', {
        className: 'dshbot-' + name, title: label, 'aria-label': label, 'aria-expanded': expanded, onClick: click,
      }, h(Icon, { name }))
      const toggle = name => event => {
        trigger.current = event.currentTarget
        if (panel === 'browser' && typeof browserCloseRef.current === 'function') {
          if (panel === name) browserCloseRef.current()
          else browserCloseRef.current(() => setPanel(name))
          return
        }
        setPanel(panel === name ? '' : name)
      }
      const openBrowser = () => {
        trigger.current = browserTrigger.current
        setPanel('browser')
      }
      const browserTrigger = React.useRef(null)
      const [attempt, retry] = React.useReducer(n => n + 1, 0)
      React.useEffect(() => {
        // /recent also reconnects a suspended session on demand.
        if (attempt > 0) api('/open', { dotId: dot.id }).catch(() => {})
      }, [dot.id, attempt])
      const browserPanel = panel === 'browser'
      const browserStream = browserPanel && dot.browserTransport === 'ws-v2'
      const browserDedicated = browserPanel
      const startResize = event => {
        if (event.button !== 0) return
        event.preventDefault()
        const aside = event.currentTarget.parentElement
        const page = aside?.parentElement
        if (!page) return
        const rect = page.getBoundingClientRect()
        if (rect.width < 960) return
        const move = (moveEvent) => {
          const width = Math.max(360, Math.min(rect.width - 360, rect.right - moveEvent.clientX))
          setBrowserMax(false)
          setBrowserWidth(Math.round((width / rect.width) * 1000) / 10)
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }
      const toggleEnlarge = () => {
        if (browserMax) {
          setBrowserMax(false)
          setBrowserWidth(55)
          return
        }
        const rect = sidebar.current?.parentElement?.getBoundingClientRect?.()
        let percent = 82
        if (rect && rect.width > 0) {
          percent = Math.max(40, Math.min(82, Math.round(((rect.width - 360) / rect.width) * 1000) / 10))
        }
        setBrowserWidth(percent)
        setBrowserMax(true)
      }
      return h(React.Fragment, null, h('section', { className: 'dshbot-chat' + (browserDedicated ? ' dshbot-chat-browser' : '') },
        h('header', { className: 'dshbot-chat-head' },
          h('button', { className: 'dshbot-profile', title: 'Dot 资料与服务器状态', 'aria-haspopup': 'dialog', onClick: () => setPrefs('profile') },
            h(Face, { value: dot.emoji }), h('strong', null, dot.name)),
          activities.length > 0 && h('div', { className: 'dshbot-activity-pick' },
            h('select', {
              'aria-label': '筛选活动视图', title: '默认显示全部对话，也可按活动筛选', value: activityId || 'all',
              onChange: event => chooseActivity(event.target.value),
            },
              h('option', { value: 'all' }, '全部对话'),
              activities.map(item => h('option', { key: item.id, value: item.id }, item.title)))),
          h('div', { className: 'dshbot-head-actions' },
            h('div', { className: 'dshbot-tools' },
              action('history', '活动', toggle('activity'), panel === 'activity'),
              dot.browser && h('button', {
                ref: browserTrigger, className: 'dshbot-browser', title: '云浏览器', 'aria-label': '云浏览器',
                'aria-expanded': browserPanel, onClick: toggle('browser'),
              }, h(Icon, { name: 'browser' })),
              action('mail', '独立邮箱', toggle('mail'), panel === 'mail'),
              action('settings', 'Dot 设置', () => setPrefs('settings'))))),
        h(DotChat, {
          dot, activities, activityId, attempt, onInvalid, onOpenBrowser: openBrowser,
          onOpenPanel: name => setPanel(name), fontSize, onFontSize: setFontSize,
          onSwitchActivity: chooseActivity, onFollowActivity: followActivity, onActivitiesChanged: applyActivities,
        })),
        prefs && h(DotSettings, {
          dot, activities, mode: prefs,
          onSave: async payload => { await onSave(payload); setPrefs('') },
          onReconnect: () => { retry(); setPrefs('') },
          onClose: () => setPrefs(''),
        }),
        panel && h('aside', {
          className: 'dshbot-side' + (browserDedicated ? ' dshbot-browser-side' : ''),
          ref: sidebar, tabIndex: -1,
          style: browserDedicated ? { flexBasis: browserWidth + '%' } : undefined,
          'aria-label': panel === 'mail' ? '独立邮箱' : panel === 'browser' ? '云浏览器' : '活动',
        },
          browserPanel && h('button', {
            type: 'button', className: 'dshbot-browser-resizer', title: '拖动调整浏览器宽度',
            'aria-label': '拖动调整浏览器宽度', onPointerDown: startResize,
          }),
          panel === 'mail' ? h(Mailbox, { dot, onClose: closePanel })
            : panel === 'browser' ? h(CloudBrowser, {
              dot,
              onClose: closePanel,
              onEnlarge: toggleEnlarge,
              enlarged: browserMax,
              closeHandlerRef: browserCloseRef,
            })
              : h(Activity, {
                dotId: dot.id, activityId, onSelectActivity: chooseActivity,
                onActivitiesChanged: applyActivities, onClose: closePanel,
              })))
    }

    // Keep presence independent of the selected panel and the sidebar's width.
    // Proactive replies land in the conversation itself; no floating notice.
    function presence() {
      let stopped = false
      let pending = false
      let lastInput = 0
      let retryTimer
      async function ping() {
        if (pending || document.hidden || !document.hasFocus() || document.querySelector('[aria-modal="true"],.dshbot-scrim')) return
        pending = true
        clearTimeout(retryTimer)
        const isTyping = Date.now() - lastInput < 30000
        try {
          const result = await api('/presence', { typing: isTyping })
          if (stopped || document.hidden) return
          if (result.pending && !isTyping) retryTimer = setTimeout(ping, 3000)
        } catch { /* Retry when the host is reachable again. */ }
        finally { pending = false }
      }
      const typing = () => { lastInput = Date.now() }
      const timer = setInterval(ping, 30000)
      const initial = setTimeout(ping, 1500)
      window.addEventListener('focus', ping)
      document.addEventListener('visibilitychange', ping)
      document.addEventListener('input', typing)
      return () => {
        stopped = true
        clearInterval(timer)
        clearTimeout(initial)
        clearTimeout(retryTimer)
        window.removeEventListener('focus', ping)
        document.removeEventListener('visibilitychange', ping)
        document.removeEventListener('input', typing)
      }
    }

    function Management() {
      const { state, failure, refresh } = useDotStatus()
      const dot = state?.dots[0]
      const time = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: state.timeZone, hour12: false }) : '等待检查'
      const row = (label, value) => h('div', { className: 'dshbot-stat' }, h('span', null, label), h('strong', null, value))
      return h('section', { className: 'dshbot-management' },
        h('style', null, CSS),
        h('div', { className: 'dshbot-dialog-head' }, h('h2', null, 'Dot 管理'),
          h('button', { className: 'dshbot-ghost', onClick: refresh }, '刷新状态')),
        failure && h('div', { className: 'dshbot-error', role: 'alert' }, '连接失败 · ' + failure),
        dot && h(React.Fragment, null,
          h('div', { className: 'dshbot-stats' },
            row('云端连接', failure ? '断开' : state ? '已连接' : '读取中…'),
            row('会话状态', failure ? '未知' : !state ? '读取中…' : state.ready === false ? '未就绪' : dot.running ? '执行中' : dot.attached ? '在线 · 空闲' : '未连接'),
            row('服务启动', time(state.startedAt)), row('最近检查', time(state.lastCheckAt)),
            row('定时时区', state.timeZone), row('版本', state.version)),
          state.recoveryError && h('div', { className: 'dshbot-error', role: 'alert' }, '恢复错误 · ' + state.recoveryError),
          state.migrationNotice && h('div', { className: 'dshbot-muted', role: 'status' }, state.migrationNotice)))
    }

    function DshbotPage() {
      const [dot, setDot] = React.useState(() => profile?.sessionId ? profile : null)
      const [failure, setFailure] = React.useState('')
      const [failureCode, setFailureCode] = React.useState('')
      const [versionWarn, setVersionWarn] = React.useState(null)
      const [setupUrl, setSetupUrl] = React.useState('http://127.0.0.1:13080')
      const [setupToken, setSetupToken] = React.useState('')
      const [setupBusy, setSetupBusy] = React.useState(false)
      const [setupError, setSetupError] = React.useState('')
      const [setupNote, setSetupNote] = React.useState('')
      const [attempt, retry] = React.useReducer(n => n + 1, 0)
      React.useEffect(() => {
        const onMismatch = event => setVersionWarn(event.detail ?? null)
        window.addEventListener('dshbot:version-mismatch', onMismatch)
        return () => window.removeEventListener('dshbot:version-mismatch', onMismatch)
      }, [])
      React.useEffect(() => {
        let disposed = false
        setFailure('')
        setFailureCode('')
        loadProfile().then(async next => {
          if (disposed) return
          if (!next.sessionId) {
            setDot(null)
            const opened = await api('/open', { dotId: next.id })
            if (disposed) return
            next = { ...next, sessionId: opened.sessionId }
            profile = next
          }
          setDot(next)
        }).catch(err => {
          if (disposed) return
          if (err.status === 401 || err.status === 403) {
            profile = null
            setDot(null)
          }
          setFailure(err.message)
          setFailureCode(err.code ?? '')
        })
        return () => { disposed = true }
      }, [attempt])

      const submitSetup = async event => {
        event.preventDefault()
        setSetupBusy(true)
        setSetupError('')
        setSetupNote('')
        try {
          const result = await api('/bridge/config', { url: setupUrl.trim(), token: setupToken.trim() })
          setSetupToken('')
          if (result.versionMismatch) {
            setVersionWarn({ pluginVersion: result.pluginVersion, cloudVersion: result.cloudVersion })
          }
          if (result.overriddenByEnv) {
            setSetupNote('已保存到本地配置文件，但当前进程设置了 DSHBOT_CLOUD_URL / DSHBOT_CLOUD_TOKEN 环境变量，环境变量优先级更高。')
          } else {
            retry()
          }
        } catch (err) {
          setSetupError(err.message)
        } finally {
          setSetupBusy(false)
        }
      }

      const showSetup = failureCode === 'cloud_not_configured' || failureCode === 'cloud_credentials_rejected'

      const saveDot = async payload => {
        const result = await api('/dot/save', payload)
        profile = result.dot
        setDot(result.dot)
        return result.dot
      }
      const invalidate = () => {
        profile = null
        setDot(null)
        retry()
      }

      return h('div', { className: 'dshbot-page' },
        versionWarn && h('div', { className: 'dshbot-boot-toast', role: 'status' },
          h('span', { className: 'dshbot-boot-toast-msg' },
            `版本不兼容提示：插件 ${versionWarn.pluginVersion || '?'} 与云端服务 ${versionWarn.cloudVersion || '?'} 的主/次版本不一致，建议同步升级。`),
          h('button', { type: 'button', className: 'dshbot-ghost', onClick: () => setVersionWarn(null) }, '知道了')),
        failure && !showSetup && h('div', { className: 'dshbot-boot-toast', role: 'alert' },
          h('span', { className: 'dshbot-boot-toast-msg' }, failure),
          h('button', { type: 'button', className: 'dshbot-ghost', onClick: retry }, '重试')),
        dot ? h(DotSession, {
          key: JSON.stringify([dot.id, dot.sessionId]), dot, onSave: saveDot, onInvalid: invalidate,
          onReload: async () => {
            try { const next = await loadProfile(); setDot(next) } catch { /* keep the current profile */ }
          },
        })
          : showSetup
            ? h('div', { className: 'dshbot-blank' },
                h('form', { className: 'dshbot-setup', onSubmit: submitSetup },
                  h('h2', null, '连接 DshbOT 云端服务'),
                  h('p', { className: 'dshbot-setup-hint' }, failure),
                  h('label', null,
                    h('span', null, '云端服务地址（或本地 SSH 隧道）'),
                    h('input', {
                      type: 'url', required: true, placeholder: 'http://127.0.0.1:13080',
                      value: setupUrl, onChange: e => setSetupUrl(e.target.value),
                    })),
                  h('label', null,
                    h('span', null, 'API Token（与云端 DSHBOT_API_TOKEN 一致）'),
                    h('input', {
                      type: 'password', required: true, placeholder: '输入云端固定 Token',
                      value: setupToken, onChange: e => setSetupToken(e.target.value),
                    })),
                  setupError && h('p', { className: 'dshbot-setup-err', role: 'alert' }, setupError),
                  setupNote && h('p', { className: 'dshbot-setup-hint', role: 'status' }, setupNote),
                  h('div', { className: 'dshbot-setup-actions' },
                    h('button', { type: 'submit', className: 'dshbot-primary', disabled: setupBusy },
                      setupBusy ? '测试并保存中…' : '测试并保存'),
                    h('button', { type: 'button', className: 'dshbot-ghost', onClick: retry, disabled: setupBusy }, '重试')),
                  h('small', { className: 'dshbot-setup-hint' }, 'Token 仅保存在本地 DSH 宿主的 bridge.json（0600），不会进入浏览器响应或日志。')))
          : h('div', { className: 'dshbot-blank' },
              h('div', { className: 'dshbot-boot', role: 'status', 'aria-live': 'polite' },
                !failure && h(DotRing, { large: true }),
                h('span', null, failure ? '云端暂时不可用，可在上方提示中重试' : '正在打开 Dot…'))))
    }

    const CSS = `
.dshbot-management{padding:12px 22px 32px;max-width:760px;box-sizing:border-box;overflow:auto;height:100%;font-size:13px}
.dshbot-setup{display:grid;gap:12px;width:min(420px,92vw);padding:20px 22px;border:1px solid color-mix(in oklab,currentColor 16%,transparent);border-radius:14px;background:var(--dsw-alias-bg-base,light-dark(#fff,#18181b));text-align:left}
.dshbot-setup h2{margin:0;font-size:16px}
.dshbot-setup label{display:grid;gap:5px;font-size:12px}
.dshbot-setup input{box-sizing:border-box;width:100%;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in oklab,currentColor 20%,transparent);background:transparent;color:inherit;font:inherit}
.dshbot-setup-hint{margin:0;font-size:12px;opacity:.72;line-height:1.45}
.dshbot-setup-err{margin:0;font-size:12px;color:#e5484d}
.dshbot-setup-actions{display:flex;gap:8px;align-items:center}
.dshbot-management h2{font-size:18px}
.dshbot-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:16px;padding:16px;border:1px solid color-mix(in oklab,currentColor 15%,transparent);border-radius:12px}
.dshbot-stat{display:grid;gap:5px}
.dshbot-stat span{font-size:12px;opacity:.65}
.dshbot-glyph{display:inline-flex;align-items:center;justify-content:center;border-radius:8px;padding:5px;cursor:pointer;color:inherit;opacity:.72}
.dshbot-glyph:hover{opacity:1;background:color-mix(in oklab,currentColor 8%,transparent)}
.dshbot-page{--dot-bg:light-dark(#f6f6f7,#0d0d0f);--dot-surface:light-dark(#ffffff,#161618);--dot-elevated:light-dark(#f2f2f4,#1f1f23);--dot-soft:light-dark(#ececef,#252529);--dot-line:light-dark(rgba(0,0,0,.07),rgba(255,255,255,.08));--dot-muted:light-dark(#6b6b73,#9b9ba4);--dot-ink:light-dark(#141416,#f2f2f4);--dot-cta-bg:light-dark(#141416,#f4f4f6);--dot-cta-ink:light-dark(#ffffff,#111113);display:flex;height:100%;min-height:0;background:var(--dot-bg);color:var(--dot-ink);position:relative;isolation:isolate;container:dshbot / inline-size}
.dshbot-chat{display:grid;flex:1;container:chat / inline-size;grid-template-rows:auto minmax(0,1fr);min-height:0;min-width:0;background:var(--dot-bg);color:var(--dot-ink)}
.dshbot-chat-head{position:relative;display:flex;align-items:center;justify-content:space-between;gap:10px;box-sizing:border-box;min-height:56px;padding:10px max(16px,calc(50% - 390px));background:color-mix(in oklab,var(--dot-bg) 82%,transparent);backdrop-filter:blur(14px);z-index:4}
.dshbot-profile,.dshbot-history,.dshbot-faces button{border:0;background:transparent;color:inherit;font:inherit;cursor:pointer}
.dshbot-profile,.dshbot-history{display:flex;align-items:center;border-radius:9999px;padding:4px 10px 4px 6px}
.dshbot-profile{gap:8px;max-width:100%;min-width:0;background:var(--dot-surface);border:1px solid var(--dot-line);box-shadow:0 1px 3px rgba(0,0,0,.06)}
.dshbot-profile:hover{background:var(--dot-elevated)}
.dshbot-profile .dshbot-face{font-size:20px;flex:none}
.dshbot-profile strong{box-sizing:border-box;max-width:100%;font-size:14px;line-height:20px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshbot-tools{display:flex;flex:none;gap:4px;-webkit-app-region:no-drag}
.dshbot-tools button,.dshbot-filters button{font:inherit;background:none;border:0;color:inherit;cursor:pointer}
.dshbot-tools button{display:grid;place-items:center;width:32px;height:32px;border-radius:9999px;padding:0;opacity:.78;background:var(--dot-surface);border:1px solid var(--dot-line)}
.dshbot-tools button:hover,.dshbot-tools button[aria-expanded=true]{background:var(--dot-elevated);opacity:1}
.dshbot-head-actions{display:flex;align-items:center;gap:6px;flex:none}
.dshbot-font{display:flex;align-items:center;gap:0;flex:none;background:var(--dot-surface);border:1px solid var(--dot-line);border-radius:9999px;padding:2px}
.dshbot-font button{display:grid;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:9999px;background:transparent;color:inherit;font:inherit;font-size:11px;font-weight:600;line-height:1;cursor:pointer;opacity:.68;-webkit-app-region:no-drag}
.dshbot-font button:hover{background:var(--dot-elevated);opacity:1}
.dshbot-font button:disabled{opacity:.28;cursor:default}
.dshbot-switch{display:flex;align-items:center;justify-content:space-between}
.dshbot-switch input{appearance:none;margin:0;padding:3px;background:color-mix(in oklab,currentColor 20%,transparent);border-radius:9999px;width:36px;cursor:pointer;transition:background-color 140ms}
.dshbot-switch input:before{content:"";display:block;background:var(--dot-surface,#fff);border-radius:50%;width:14px;height:14px;transition:transform 140ms}
.dshbot-switch input:checked{background:var(--dot-cta-bg,#141416)}
.dshbot-switch input:checked:before{transform:translateX(16px);background:var(--dot-cta-ink,#fff)}
.dshbot-schedule-fold{border:1px solid var(--dot-line);border-radius:12px;background:var(--dot-elevated);padding:0;margin:0}
.dshbot-schedule-fold>summary{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;cursor:pointer;list-style:none;font-size:13px}
.dshbot-schedule-fold>summary strong{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshbot-schedule-fold>summary span{flex:none;font-size:11.5px}
.dshbot-schedule-fold>.dshbot-schedule{border:0;border-top:1px solid var(--dot-line);border-radius:0;background:transparent}
.dshbot-day.dshbot-day-on{background:var(--dot-cta-bg);color:var(--dot-cta-ink)}
.dshbot-config textarea,.dshbot-config input[type=time]{font:inherit;resize:vertical;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:10px;padding:10px;color:inherit}
.dshbot-config .dshbot-mail-grid input,.dshbot-config select{font:inherit;box-sizing:border-box;width:100%;min-width:0;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:10px;padding:10px;color:inherit}
.dshbot-config input[type=email],.dshbot-config input[type=password]{font:inherit;box-sizing:border-box;width:100%;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:10px;padding:10px;color:inherit}
.dshbot-mail-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px}
.dshbot-mail-server{display:grid;gap:7px}
.dshbot-mail-server strong{font-size:13px;font-weight:600}
.dshbot-mail-actions{display:flex;flex-wrap:wrap;gap:8px}
.dshbot-mail-note{font-size:12px;line-height:1.5;opacity:.7;overflow-wrap:anywhere}
.dshbot-schedules{display:grid;gap:10px}
.dshbot-schedule{display:grid;gap:8px;padding:10px;border-radius:12px;background:color-mix(in oklab,currentColor 5%,transparent)}
.dshbot-schedule-head{display:flex;align-items:center;gap:8px}
.dshbot-schedule-head input{flex:1;min-width:0;box-sizing:border-box;font:inherit;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:10px;padding:9px 10px;color:inherit}
.dshbot-schedule-when{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.dshbot-weekdays{display:flex;gap:4px}
.dshbot-day{font:inherit;font-size:12px;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:color-mix(in oklab,currentColor 8%,transparent);color:inherit;cursor:pointer;opacity:.55}
.dshbot-day-on{opacity:1;background:#4378f3;color:#fff}
.dshbot-muted{font-size:12px;line-height:1.5;opacity:.6;overflow-wrap:anywhere}
.dshbot-memory{display:grid;gap:10px}
.dshbot-memory-bar{display:flex;align-items:center;gap:8px}
.dshbot-memory-bar .dshbot-muted{flex:none}
.dshbot-memory-bar input,.dshbot-memory-add input,.dshbot-memory-add select{font:inherit;box-sizing:border-box;min-width:0;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:9px;padding:8px 10px;color:inherit}
.dshbot-memory-bar input{flex:1}
.dshbot-memory-list{display:grid;gap:4px;max-height:220px;overflow:auto;overscroll-behavior:contain}
.dshbot-memory-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;align-items:center;gap:8px;padding:6px 8px;border-radius:9px;font-size:13px;line-height:1.45}
.dshbot-memory-row:hover{background:color-mix(in oklab,currentColor 6%,transparent)}
.dshbot-memory-kind{font-size:11px;padding:2px 7px;border-radius:6px;white-space:nowrap;background:color-mix(in oklab,#4d6bfe 14%,transparent);color:light-dark(#3552d8,#9db3ff)}
.dshbot-memory-text{overflow-wrap:anywhere}
.dshbot-memory-action{width:22px;height:22px;font-size:13px;opacity:.55}
.dshbot-memory-add{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:8px;align-items:center}
.dshbot-section{display:grid;gap:10px;padding-top:14px;border-top:1px solid color-mix(in oklab,currentColor 12%,transparent)}
.dshbot-section-head{display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:600}
.dshbot-section-head .dshbot-ghost{padding:3px 9px;font-size:12px}
.dshbot-section>.dshbot-ghost{justify-self:start}
.dshbot-status{display:grid;gap:7px}
.dshbot-status>div{display:flex;align-items:baseline;justify-content:space-between;gap:14px;font-size:13px;line-height:1.5}
.dshbot-status span{flex:none;opacity:.55}
.dshbot-status strong{font-weight:500;text-align:right;min-width:0;overflow-wrap:anywhere}
.dshbot-face{display:inline-grid;place-items:center;font-size:40px;line-height:1;width:1.3em;height:1.3em;justify-self:center}
.dshbot-bot{position:relative;background:linear-gradient(145deg,#94dfff,#5376f7 55%,#3540bf);border-radius:45% 45% 36% 36%;box-shadow:inset 0 -3px 3px #191f9144,0 3px 8px #2840a329}
.dshbot-bot i{display:grid;place-items:center;font:700 .54em/1 monospace;text-align:center;color:#9cf6ff;background:#17254f;width:81%;height:2em;border-radius:38%;box-shadow:inset 0 2px 3px #070a24}
.dshbot-profile .dshbot-bot{height:1.1em;margin-bottom:.1em;box-shadow:inset 0 -4px 5px #191f9155,0 .54em 0 -.28em #5983fa}
.dshbot-profile .dshbot-bot i{font-size:.42em;width:71%;margin-top:.1em}
.dshbot-profile .dshbot-bot:before,.dshbot-profile .dshbot-bot:after{content:"";position:absolute;background:#5078f9;border-radius:40%}
.dshbot-profile .dshbot-bot:before{top:100%;width:.16em;height:.31em;left:.14em;box-shadow:.86em 0 #5078f9}
.dshbot-profile .dshbot-bot:after{top:123%;width:.19em;height:.2em;left:.38em;box-shadow:.35em 0 #5078f9}
.dshbot-faces{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:9px}
.dshbot-faces button{border:2px solid transparent;border-radius:16px;padding:10px 0;background:color-mix(in oklab,currentColor 5%,transparent)}
.dshbot-faces button:hover,.dshbot-faces button[aria-pressed=true]{border-color:#6486ff}
.dshbot-faces .dshbot-face{font-size:clamp(20px,4vw,36px)}
.dshbot-scrim .dshbot-config-body>.dshbot-face{font-size:60px}
.dshbot-scrim .dshbot-name input{font-size:26px;font-weight:650;border:0;text-align:center;background:transparent}
.dshbot-side{--surface:var(--dot-surface);--soft:var(--dot-elevated);--muted:var(--dot-muted);background:var(--surface);color:var(--dot-ink);border:1px solid var(--dot-line);border-radius:20px;margin:10px 10px 10px 0;width:clamp(320px,30cqw,400px);box-sizing:border-box;min-height:0;outline:none;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;z-index:5;box-shadow:0 12px 32px light-dark(rgba(0,0,0,.08),rgba(0,0,0,.45))}
@container dshbot (max-width:840px){
  .dshbot-chat:has(~ .dshbot-side){visibility:hidden}
  .dshbot-side{position:absolute;inset:8px;width:auto;margin:0;border-radius:18px}
}
.dshbot-activity{padding:0 12px 24px}
.dshbot-activity .dshbot-dialog-head{padding:16px 6px 12px 10px}
.dshbot-activity h2{font-size:18px;margin:0}
.dshbot-mail-panel{padding:0 12px 24px;font-size:13px}
.dshbot-mail-panel .dshbot-dialog-head{padding:16px 6px 12px 10px}
.dshbot-mail-panel h2{font-size:18px;margin:0}
.dshbot-mail-address{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin:2px 0 12px;padding:0 4px;overflow-wrap:anywhere}
.dshbot-mail-address strong{font-size:15px}
.dshbot-mail-address small{opacity:.55;flex:none}
.dshbot-mail-compose{display:grid;gap:8px;padding:12px 4px;margin:10px 0;border-block:1px solid color-mix(in oklab,currentColor 12%,transparent)}
.dshbot-mail-compose input,.dshbot-mail-compose textarea{font:inherit;box-sizing:border-box;width:100%;min-width:0;resize:vertical;background:var(--soft,light-dark(#f3f3f5,#232325));border:0;border-radius:10px;padding:9px;color:inherit}
.dshbot-mail-title{margin:20px 6px 4px;font-size:13px;color:var(--muted,#696970);font-weight:500}
.dshbot-mail-item{border-radius:12px;margin-block:3px;padding:2px 4px}
.dshbot-mail-item:hover,.dshbot-mail-item[open]{background:var(--soft,light-dark(#f3f3f5,#232325))}
.dshbot-mail-item summary{display:grid;gap:4px;padding:10px 8px;cursor:pointer;list-style:none;overflow-wrap:anywhere}
.dshbot-mail-item summary b{font-size:14px;font-weight:550}
.dshbot-mail-item summary small{font-size:12px;opacity:.6}
.dshbot-mail-item p{padding:0 8px 6px;margin:0;font-size:13px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto}
.dshbot-mail-item>small{display:block;padding:0 8px 10px}
.dshbot-browser-panel{padding:0 12px 24px;font-size:13px}
.dshbot-browser-panel .dshbot-dialog-head{padding:16px 6px 12px 10px}
.dshbot-browser-panel h2{font-size:18px;margin:0}
.dshbot-browser-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 4px 10px}
.dshbot-browser-bar strong{margin-right:auto;font-size:14px;font-weight:600}
.dshbot-browser-url{white-space:nowrap;overflow:auto;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;padding:7px 9px;margin:0 0 8px;background:var(--soft);border-radius:9px;color:var(--muted)}
.dshbot-browser-tabs{display:flex;gap:6px;margin-bottom:8px}
.dshbot-browser-tabs select{flex:1;min-width:0;font:inherit;background:var(--soft);border:0;border-radius:9px;padding:7px 9px;color:inherit}
.dshbot-browser-form{display:flex;gap:6px;padding:8px 0}
.dshbot-browser-form input{flex:1;min-width:0;font:inherit;box-sizing:border-box;background:var(--soft);border:0;border-radius:9px;padding:8px 10px;color:inherit}
.dshbot-browser-viewport{width:100%;height:100%;overflow:auto;border-radius:10px;background:#fff;border:1px solid color-mix(in oklab,currentColor 14%,transparent);overscroll-behavior:contain;box-sizing:border-box}
.dshbot-browser-screen{display:block;width:100%;height:auto;aspect-ratio:8/5;user-select:none;-webkit-touch-callout:none}
.dshbot-browser-actions{display:flex;flex-wrap:wrap;gap:6px;padding:8px 0}
.dshbot-browser-note{display:block;font-size:12px;line-height:1.5;color:var(--muted);overflow-wrap:anywhere}
.dshbot-legacy-pad{margin:0 12px 8px;flex:none}
.dshbot-legacy-takeover{margin:0 12px 8px;padding:7px 10px;border-radius:9px;border:1px solid color-mix(in oklab,#4d6bfe 35%,transparent);background:color-mix(in oklab,#4d6bfe 7%,transparent);flex:none}
.dshbot-legacy-takeover summary{display:flex;align-items:baseline;gap:8px;cursor:pointer;list-style:none;font-size:12px;line-height:1.4;min-width:0}
.dshbot-legacy-takeover summary strong{flex:none;color:light-dark(#2c46c9,#a3b8ff)}
.dshbot-legacy-takeover summary span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.85}
.dshbot-legacy-takeover[open] summary span{white-space:normal;overflow:visible}
.dshbot-legacy-takeover small{display:block;margin-top:5px;font-size:11.5px;opacity:.68;line-height:1.4}
.dshbot-legacy-stage{flex:1 1 auto;min-height:220px;margin:0 12px;overflow:hidden;display:flex;flex-direction:column}
.dshbot-legacy-foot{flex:none;padding:8px 12px 10px;display:grid;gap:6px}
.dshbot-legacy-keys{display:flex;align-items:center;gap:4px;overflow-x:auto;scrollbar-width:none}
.dshbot-legacy-keys .dshbot-ghost{padding:4px 8px;font-size:12px;white-space:nowrap;flex:none}
.dshbot-legacy-foot .dshbot-browser-form{padding:0}
.dshbot-browser-legacy .dshbot-browser-head-actions .dshbot-primary{padding:6px 12px;font-size:12.5px}
.dshbot-browser-legacy .dshbot-browser-head-actions .dshbot-ghost{padding:5px 10px;font-size:12px}
.dshbot-takeover-card{display:grid;gap:10px;width:min(420px,100%);padding:14px 16px;border-radius:18px;border:1px solid var(--dot-line);background:var(--dot-surface);box-shadow:0 6px 20px light-dark(rgba(0,0,0,.05),rgba(0,0,0,.28))}
.dshbot-takeover-head{display:flex;align-items:center;gap:10px;min-width:0}
.dshbot-live-dot{flex:none;width:10px;height:10px;border-radius:50%;background:#2fa26b;box-shadow:0 0 0 3px color-mix(in oklab,#2fa26b 20%,transparent)}
.dshbot-live-dot[data-state=waiting]{background:#e6a342;box-shadow:0 0 0 3px color-mix(in oklab,#e6a342 22%,transparent)}
.dshbot-takeover-meta{display:grid;gap:1px;min-width:0}
.dshbot-takeover-meta strong{font-size:13.5px;font-weight:600;line-height:1.3}
.dshbot-takeover-meta span{font-size:11.5px;color:var(--dot-muted);line-height:1.3}
.dshbot-takeover-card p{margin:0;font-size:13px;line-height:1.5;color:var(--dot-ink);opacity:.88;overflow-wrap:anywhere}
.dshbot-takeover-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.dshbot-takeover-foot small{font-size:11.5px;color:var(--dot-muted)}
.dshbot-takeover-foot .dshbot-primary{padding:6px 14px;font-size:12.5px}
.dshbot-side.dshbot-browser-side{flex:0 1 auto;flex-basis:54%;width:auto;max-width:none;overflow:hidden;display:flex;flex-direction:column;position:relative;min-height:0;border-radius:20px;margin:10px 10px 10px 0;border:1px solid var(--dot-line);box-shadow:0 16px 40px light-dark(rgba(0,0,0,.1),rgba(0,0,0,.5))}
.dshbot-browser-side .dshbot-browser-panel{display:flex;flex-direction:column;flex:1 1 auto;height:100%;min-height:0;padding:0;font-size:13px;overflow:hidden;position:relative;font-size:13px}
.dshbot-browser-resizer{position:absolute;left:-3px;top:0;bottom:0;width:7px;padding:0;border:0;background:transparent;cursor:col-resize;z-index:8;-webkit-app-region:no-drag}
.dshbot-browser-resizer:hover,.dshbot-browser-resizer:focus-visible{background:color-mix(in oklab,#4d6bfe 30%,transparent)}
.dshbot-browser-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px 8px;flex:none}
.dshbot-browser-head h2{font-size:16px;margin:0;font-weight:650}
.dshbot-browser-title{display:flex;align-items:center;gap:8px;min-width:0}
.dshbot-browser-pill{font-size:11px;line-height:1;padding:4px 8px;border-radius:999px;background:color-mix(in oklab,currentColor 8%,transparent);color:var(--muted);white-space:nowrap}
.dshbot-browser-pill[data-mode=human]{background:color-mix(in oklab,#2fa26b 18%,transparent);color:light-dark(#1c7a4f,#8be0b3)}
.dshbot-browser-pill[data-mode=waiting],.dshbot-browser-pill[data-mode=paused]{background:color-mix(in oklab,#e6a342 20%,transparent);color:light-dark(#8a5a10,#f0c27c)}
.dshbot-browser-head-actions{display:flex;align-items:center;gap:4px;flex:none}
.dshbot-browser-toolbar{display:flex;align-items:center;gap:4px;padding:0 12px 8px;flex:none}
.dshbot-browser-toolbar .dshbot-ghost{padding:4px 8px;min-width:28px;font-size:16px;line-height:1}
.dshbot-browser-address{flex:1;min-width:0;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);border:1px solid var(--dot-line);border-radius:9999px;padding:6px 12px;color:inherit}
.dshbot-browser-address[readonly]{color:var(--muted)}
.dshbot-browser-stream .dshbot-decision{margin:0 12px 8px;flex:none}
.dshbot-browser-stream .dshbot-error,.dshbot-browser-stream .dshbot-browser-notice{margin:0 12px 8px;flex:none}
.dshbot-browser-notice{font-size:12px;line-height:1.5;padding:7px 10px;border-radius:9px;background:color-mix(in oklab,#4d6bfe 9%,transparent);overflow-wrap:anywhere}
.dshbot-browser-stage{position:relative;flex:1 1 auto;min-height:160px;margin:0 12px;background:#000;border-radius:10px;overflow:hidden;direction:ltr;user-select:none;touch-action:none}
.dshbot-browser-canvas{display:block;width:100%;height:100%;outline:none}
.dshbot-browser-keys{position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;resize:none;pointer-events:none}
.dshbot-browser-overlay{position:absolute;inset:0;display:grid;place-content:center;gap:10px;padding:20px;text-align:center;background:rgba(0,0,0,.74);color:#fff;pointer-events:none}
.dshbot-browser-overlay strong{font-size:14px;font-weight:600;line-height:1.5}
.dshbot-browser-overlay small,.dshbot-browser-overlay p{font-size:12px;line-height:1.5;opacity:.8;margin:0}
.dshbot-browser-control{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 12px 4px;flex:none}
.dshbot-browser-state{display:grid;gap:3px;min-width:0;flex:1 1 150px}
.dshbot-browser-state strong{font-size:13px;font-weight:600}
.dshbot-browser-state small{font-size:11px;line-height:1.4;opacity:.6;overflow-wrap:anywhere}
.dshbot-browser-control-actions{display:flex;gap:6px;flex-wrap:wrap;flex:none}
.dshbot-browser-dialog-wrap{position:absolute;inset:0;z-index:20;display:grid;place-items:center;padding:16px;background:rgba(0,0,0,.4)}
.dshbot-browser-dialog{display:grid;gap:10px;max-width:330px;padding:16px;border-radius:14px;background:light-dark(#fff,#1b1b1e);color:light-dark(#222226,#ededee);box-shadow:0 12px 36px rgba(0,0,0,.35)}
.dshbot-browser-dialog p{margin:0;font-size:13px;line-height:1.5;opacity:.75}
.dshbot-browser-dialog-actions{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
@container dshbot (min-width:960px){
  .dshbot-chat-browser{min-width:360px}
}
@container dshbot (max-width:959.98px){
  .dshbot-chat-browser{visibility:hidden}
  .dshbot-browser-side{position:absolute;inset:0;flex:none !important;width:100% !important;max-width:none;border:0;z-index:7}
  .dshbot-browser-resizer{display:none}
}
.dshbot-decision{display:grid;gap:8px;margin:0 0 10px;padding:12px;border-radius:12px;border:1px solid color-mix(in oklab,#4d6bfe 40%,transparent);background:color-mix(in oklab,#4d6bfe 7%,transparent)}
.dshbot-decision p{margin:0;overflow-wrap:anywhere}
.dshbot-decision small{font-size:12px;line-height:1.5;opacity:.65}
.dshbot-activity h3{margin:21px 10px 4px;font-size:13px;color:var(--muted);font-weight:500}
.dshbot-filters{position:sticky;top:0;background:var(--surface);padding:4px 6px;display:flex;gap:4px;z-index:1}
.dshbot-filters button{border-radius:18px;padding:6px 13px;color:var(--muted);font-size:13px}
.dshbot-filters button:hover,.dshbot-filters button[aria-pressed=true]{background:var(--soft);color:inherit}
.dshbot-activity details{border-radius:14px;margin-block:3px}
.dshbot-activity details:hover,.dshbot-activity details[open]{background:var(--soft)}
.dshbot-meta{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--muted)}
.dshbot-meta time{font-variant-numeric:tabular-nums;order:-2;margin-right:4px}
.dshbot-meta:before{content:"";order:-1;width:6px;height:6px;border-radius:50%;background:#e6a342}
[data-status=completed] .dshbot-meta:before{background:#45b68b}
[data-status=error] .dshbot-meta:before{background:#ee6666}
[data-status=running] .dshbot-meta:before{background:#6995ff}
.dshbot-meta svg{margin-left:auto;width:15px}
.dshbot-activity details[open] .dshbot-meta svg{transform:rotate(180deg)}
.dshbot-activity summary b{font-size:13.5px;font-weight:600;overflow-wrap:anywhere}
.dshbot-activity summary small,.dshbot-detail small{color:var(--muted);font-size:13px}
.dshbot-detail{padding:0 12px 14px;font-size:13.5px;line-height:1.6;max-height:360px;max-width:100%;min-width:0;box-sizing:border-box;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;scrollbar-width:thin}
.dshbot-detail pre{max-width:100%;overflow-x:auto}
.dshbot-detail>:first-child{margin-top:0}
.dshbot-detail small{display:block;margin-top:12px}
.dshbot-md-fallback{white-space:pre-wrap;overflow-wrap:anywhere;font-size:inherit;line-height:inherit}
.dshbot-task-block{display:grid;gap:6px;margin-top:12px;font-size:13px}
.dshbot-task-block>strong{font-size:12px;font-weight:600;color:var(--muted)}
.dshbot-plan,.dshbot-steps{margin:0;padding-left:20px;display:grid;gap:4px}
.dshbot-plan li,.dshbot-steps li{line-height:1.45;overflow-wrap:anywhere}
.dshbot-plan li em,.dshbot-steps li em{font-style:normal;font-size:11px;opacity:.6;margin-left:8px}
.dshbot-plan li[data-status=completed] span,.dshbot-steps li[data-status=done] span{opacity:.65}
.dshbot-steps li[data-status=error] em{color:#ee6666}
@container chat (max-width:650px){
  .dshbot-chat-head{padding:8px 12px}
  .dshbot-profile strong{font-size:15px}
  .dshbot-tools button{width:28px;height:28px}
  .dshbot-font button{width:24px;height:24px}
}
.dshbot-native{display:grid;grid-template-rows:minmax(0,1fr) auto;min-width:0;min-height:0;width:100%;height:100%}
.dshbot-native{--dsh-content-font-delta:calc(var(--dsh-content-font-size,14px) - 14px);--dsh-content-font-size-secondary:min(calc(var(--dsh-content-font-size,14px) - 1px),max(13px,calc(var(--dsh-content-font-size,14px) - 2px)));--dsh-content-font-delta-secondary:calc(var(--dsh-content-font-size-secondary) - 13px);--dsw-font-markdown-h1:700 calc(21px + var(--dsh-content-font-delta))/calc(30px + var(--dsh-content-font-delta)) var(--dsw-font-family);--dsw-font-markdown-h2:700 calc(19px + var(--dsh-content-font-delta))/calc(28px + var(--dsh-content-font-delta)) var(--dsw-font-family);--dsw-font-markdown-h3:700 calc(18px + var(--dsh-content-font-delta))/calc(26px + var(--dsh-content-font-delta)) var(--dsw-font-family);--dsw-font-markdown-h4:600 var(--dsh-content-font-size,14px)/calc(24px + var(--dsh-content-font-delta)) var(--dsw-font-family);--dsw-font-markdown-base:var(--dsh-content-font-size,14px)/calc(24px + var(--dsh-content-font-delta)) var(--dsw-font-family);--dsw-font-markdown-base-strong:600 var(--dsh-content-font-size,14px)/calc(24px + var(--dsh-content-font-delta)) var(--dsw-font-family);--dsw-font-markdown-table:var(--dsh-content-font-size-secondary,13px)/calc(22px + var(--dsh-content-font-delta-secondary,0px)) var(--dsw-font-family);--dsw-font-markdown-table-head:500 var(--dsh-content-font-size-secondary,13px)/calc(22px + var(--dsh-content-font-delta-secondary,0px)) var(--dsw-font-family)}
.dshbot-thread{overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:18px 0 12px}
.dshbot-thread-inner{display:grid;gap:14px;width:min(calc(100% - 36px),780px);margin-inline:auto;overflow-wrap:anywhere}
.dshbot-earlier{justify-self:center}
.dshbot-msg{font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));width:fit-content;max-width:min(calc(100% * .82),82%);padding:11px 16px;border-radius:20px;overflow-wrap:anywhere}
.dshbot-msg>:first-child{margin-top:0}
.dshbot-msg>:last-child{margin-bottom:0}
.dshbot-msg.is-assistant{background:var(--dot-surface);border:1px solid var(--dot-line);border-bottom-left-radius:8px;box-shadow:0 2px 10px light-dark(rgba(0,0,0,.04),rgba(0,0,0,.22))}
.dshbot-msg.is-assistant pre{max-width:100%;overflow:auto}
.dshbot-msg.is-scheduled{white-space:pre-wrap;border-left:3px solid var(--dot-ink);border-radius:6px;padding:4px 12px;font-size:13px}
.dshbot-msg.is-scheduled::first-line{font-weight:600}
.dshbot-msg.is-user{margin-left:auto;white-space:pre-wrap;background:light-dark(#18181b,#2a2a30);color:light-dark(#ffffff,#f5f5f7);border-bottom-right-radius:8px;box-shadow:0 2px 8px light-dark(rgba(0,0,0,.08),rgba(0,0,0,.25))}
.dshbot-ask{display:grid;gap:8px;padding:12px 14px;border-radius:14px;border:1px solid color-mix(in oklab,#4d6bfe 36%,transparent);background:color-mix(in oklab,#4d6bfe 7%,transparent)}
.dshbot-ask>strong{font-size:13px}
.dshbot-ask>p{margin:0;font-size:14px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.dshbot-ask-options{display:flex;flex-wrap:wrap;gap:8px}
.dshbot-ask-form{display:flex;gap:8px}
.dshbot-ask-form input{flex:1;min-width:0;font:inherit;box-sizing:border-box;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:9px;padding:8px 10px;color:inherit}
.dshbot-msg-images{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px}
.dshbot-msg-images:last-child{margin-bottom:0}
.dshbot-msg-images img{display:block;max-width:min(240px,100%);max-height:240px;width:auto;height:auto;border-radius:12px;object-fit:contain}
.dshbot-composer{display:flex;flex-direction:column;gap:8px;box-sizing:border-box;width:min(calc(100% - 36px),780px);margin:6px auto 18px;padding:9px 10px 9px 12px;border:1px solid var(--dot-line);border-radius:9999px;background:var(--dot-surface);box-shadow:0 8px 28px light-dark(rgba(0,0,0,.07),rgba(0,0,0,.35))}
.dshbot-composer:has(.dshbot-attachments),.dshbot-composer:has(.dshbot-reply-bar),.dshbot-composer:has(.dshbot-image-note){border-radius:22px}
.dshbot-composer-row{display:flex;align-items:flex-end;gap:6px;min-width:0}
.dshbot-attachments{display:flex;flex-wrap:wrap;gap:8px;padding:2px 2px 0}
.dshbot-attachment{position:relative;flex:none;width:60px;height:60px}
.dshbot-attachment img{display:block;width:100%;height:100%;object-fit:cover;border-radius:12px;border:1px solid color-mix(in oklab,currentColor 12%,transparent)}
.dshbot-attachment button{position:absolute;top:3px;right:3px;width:18px;height:18px;display:grid;place-items:center;padding:0;border:0;border-radius:50%;background:#00000099;color:#fff;font:inherit;font-size:12px;line-height:1;cursor:pointer;backdrop-filter:blur(4px)}
.dshbot-attachment button:hover:not(:disabled){background:#000000cc}
.dshbot-attachment button:disabled{opacity:.4;cursor:default}
.dshbot-plus-wrap{position:relative;flex:none;display:flex;align-items:center}
.dshbot-plus-menu{position:absolute;left:0;bottom:calc(100% + 10px);z-index:25;display:grid;gap:2px;width:248px;padding:6px;border-radius:16px;border:1px solid var(--dot-line);background:var(--dot-surface);box-shadow:0 16px 40px light-dark(rgba(0,0,0,.14),rgba(0,0,0,.55))}
.dshbot-plus-menu button{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;border:0;border-radius:11px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dshbot-plus-menu button:hover:not(:disabled){background:var(--dot-elevated)}
.dshbot-plus-menu button:disabled{opacity:.38;cursor:default}
.dshbot-menu-ico{flex:none;width:30px;height:30px;display:grid;place-items:center;border-radius:9px;background:var(--dot-elevated);color:var(--dot-ink)}
.dshbot-menu-label{display:grid;gap:1px;min-width:0}
.dshbot-menu-label strong{font-size:13px;font-weight:550;line-height:1.25}
.dshbot-menu-label small{font-size:11px;color:var(--dot-muted);line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshbot-menu-sep{height:1px;margin:4px 8px;background:var(--dot-line)}
.dshbot-attach{flex:none;width:34px;height:34px;display:grid;place-items:center;border:0;border-radius:50%;background:var(--dot-elevated);color:inherit;cursor:pointer;opacity:.92;transition:background-color 140ms,transform 160ms ease,opacity 140ms}
.dshbot-attach:hover:not(:disabled){background:var(--dot-soft);opacity:1}
.dshbot-attach.is-open svg{transform:rotate(45deg)}
.dshbot-attach svg{transition:transform 160ms ease}
.dshbot-attach:disabled{opacity:.3;cursor:default}
.dshbot-act-head-title{display:flex;align-items:center;gap:8px}
.dshbot-act-head-actions{display:flex;align-items:center;gap:6px}
.dshbot-act-new-btn{padding:4px 10px;font-size:12px}
.dshbot-activity-bar{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dshbot-act-edit-toggle{flex:none;padding:4px 10px;font-size:12px}
.dshbot-danger{font:inherit;font-size:12px;font-weight:600;padding:5px 11px;border-radius:9999px;border:0;background:#e5484d;color:#fff;cursor:pointer}
.dshbot-filter-count{margin-left:4px;font-size:11px;opacity:.62;font-variant-numeric:tabular-nums}
.dshbot-act-empty{padding:12px 10px;text-align:center}
.dshbot-task-card{border-radius:14px;margin-block:4px;border:1px solid transparent;transition:background-color 120ms,border-color 120ms}
.dshbot-task-card:hover,.dshbot-task-card[open]{background:var(--soft);border-color:var(--dot-line)}
.dshbot-task-card summary{display:flex;align-items:center;gap:10px;padding:10px;cursor:pointer;list-style:none}
.dshbot-task-card summary>svg{flex:none;width:15px;opacity:.5;transition:transform 150ms ease}
.dshbot-task-card[open] summary>svg{transform:rotate(180deg)}
.dshbot-task-tile{flex:none;width:34px;height:34px;display:grid;place-items:center;border-radius:10px;font-size:14px;font-weight:700;background:color-mix(in oklab,currentColor 8%,transparent);color:var(--muted)}
.dshbot-task-tile[data-status=completed]{background:color-mix(in oklab,#2fa26b 16%,transparent);color:light-dark(#1c7a4f,#7ce0af)}
.dshbot-task-tile[data-status=running]{background:color-mix(in oklab,#4d6bfe 16%,transparent);color:light-dark(#2c46c9,#9cb4ff)}
.dshbot-task-tile[data-status=blocked],.dshbot-task-tile[data-status=scheduled]{background:color-mix(in oklab,#e6a342 18%,transparent);color:light-dark(#8a5a10,#f2c97d)}
.dshbot-task-tile[data-status=error],.dshbot-task-tile[data-status=interrupted]{background:color-mix(in oklab,#e5484d 16%,transparent);color:#e5534b}
.dshbot-task-body{flex:1;min-width:0;display:grid;gap:2px}
.dshbot-task-top{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.dshbot-task-top b{font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshbot-task-top time{flex:none;font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
.dshbot-task-sub{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshbot-activity-edit .dshbot-primary{padding:6px 13px;font-size:12px}
.dshbot-attach-busy{font-size:15px;line-height:1;opacity:.7}
.dshbot-image-note{font-size:12px;line-height:1.5;opacity:.6;padding:0 2px}
.dshbot-input{flex:1;min-width:0;field-sizing:content;min-height:22px;max-height:160px;resize:none;border:0;outline:none;background:transparent;color:inherit;font:inherit;font-size:var(--dsh-content-font-size,14px);line-height:1.5}
.dshbot-send{flex:none;border:0;border-radius:9999px;padding:7px 16px;font:inherit;font-size:13px;font-weight:600;color:var(--dot-cta-ink);background:var(--dot-cta-bg);cursor:pointer}
.dshbot-send:disabled{opacity:.3;cursor:default}
.dshbot-stop{flex:none;border:1px solid var(--dot-line);border-radius:9999px;padding:6px 12px;font:inherit;font-size:12px;color:inherit;background:var(--dot-elevated);cursor:pointer}
.dshbot-stop:disabled{opacity:.35;cursor:default}
.dshbot-blank{display:grid;place-items:center;opacity:.65}
.dshbot-boot{display:flex;flex-direction:column;align-items:center;gap:18px;opacity:.95}
.dshbot-boot span{font-size:13px;letter-spacing:.02em;opacity:.72;color:light-dark(#5c6068,#b6b8c0)}
.dshbot-boot-toast{position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:20;display:flex;align-items:center;gap:10px;box-sizing:border-box;width:min(720px,calc(100% - 24px));padding:10px 12px;border-radius:12px;background:light-dark(#fff,#232326);border:1px solid color-mix(in oklab,#e5534b 30%,transparent);box-shadow:0 12px 32px #0002;font-size:12.5px;line-height:1.5;color:inherit}
.dshbot-boot-toast-msg{flex:1;min-width:0;overflow-wrap:anywhere}
.dshbot-boot-toast .dshbot-ghost{flex:none}
.dshbot-ring{--thick:3px;display:inline-block;flex:none;box-sizing:border-box;width:17px;height:17px;border-radius:50%;border:var(--thick) solid light-dark(#7e93d6,#aeb9dd)}
.dshbot-ring.is-lg{--thick:11px;width:54px;height:54px}
.dshbot-thread-boot{display:flex;align-items:center;justify-content:center;gap:10px;padding:26px 0 6px;font-size:13px;opacity:.6}
.dshbot-thinking{display:flex;flex-direction:column;gap:7px}
.dshbot-thinking-line{display:flex;align-items:center;gap:10px}
.dshbot-thinking-tool{font-size:12px;line-height:1.4;opacity:.62}
.dshbot-dots{display:inline-flex;align-items:center;gap:4px}
.dshbot-dots i{display:block;width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.5}
.dshbot-composer{transition:border-color .16s ease,box-shadow .16s ease}
.dshbot-composer:focus-within{border-color:color-mix(in oklab,var(--dot-ink) 28%,transparent);box-shadow:0 8px 32px light-dark(rgba(0,0,0,.1),rgba(0,0,0,.45))}
.dshbot-send{transition:opacity .15s ease,transform .12s ease}
.dshbot-send:hover:not(:disabled){opacity:.88;transform:translateY(-1px)}
.dshbot-send:active:not(:disabled){transform:translateY(0)}
@media(prefers-reduced-motion:no-preference){
  .dshbot-ring{animation:dshbot-coin 1.5s cubic-bezier(.55,.06,.45,.94) infinite}
  .dshbot-ring.is-lg{animation-duration:2.1s}
  .dshbot-dots i{animation:dshbot-bounce 1.2s ease-in-out infinite}
  .dshbot-dots i:nth-child(2){animation-delay:.16s}
  .dshbot-dots i:nth-child(3){animation-delay:.32s}
  .dshbot-msg{animation:dshbot-msg-in .24s cubic-bezier(.2,.75,.25,1) both}
}
@keyframes dshbot-coin{0%{transform:perspective(260px) rotateY(0deg)}100%{transform:perspective(260px) rotateY(360deg)}}
@keyframes dshbot-bounce{0%,60%,100%{transform:translateY(0);opacity:.45}30%{transform:translateY(-4px);opacity:1}}
@keyframes dshbot-msg-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
.dshbot-primary{font:inherit;font-size:13px;font-weight:600;padding:8px 16px;border-radius:9999px;border:none;background:var(--dot-cta-bg);color:var(--dot-cta-ink);cursor:pointer;transition:opacity .14s ease}
.dshbot-primary:hover:not(:disabled){opacity:.88}
.dshbot-primary:disabled{opacity:.35;cursor:default}
.dshbot-ghost{font:inherit;font-size:12.5px;padding:6px 13px;border-radius:9999px;background:transparent;border:1px solid var(--dot-line);color:inherit;cursor:pointer}
.dshbot-ghost:hover{background:var(--dot-elevated)}
.dshbot-icon{width:30px;height:30px;display:grid;place-items:center;border-radius:9999px;border:none;background:transparent;color:inherit;font-size:15px;cursor:pointer;opacity:.75}
.dshbot-icon:hover{background:var(--dot-elevated);opacity:1}
.dshbot-empty{margin:8px 4px;font-size:12px;line-height:1.6;opacity:.55}
.dshbot-error{font-size:12px;color:#e5534b;padding:6px 8px;border-radius:8px;background:color-mix(in oklab,#e5534b 10%,transparent)}
.dshbot-scrim[open]{position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;box-sizing:border-box;margin:0;border:0;padding:0;background:#10172840;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr);place-items:center}
.dshbot-scrim::backdrop{background:transparent}
@media(prefers-reduced-motion:no-preference){
  .dshbot-profile,.dshbot-history,.dshbot-faces button,.dshbot-icon{transition:background-color 120ms,border-color 120ms}
  .dshbot-scrim[open]{animation:dshbot-fade 160ms ease-out}
  .dshbot-scrim[open]>div,.dshbot-scrim[open]>aside{animation:dshbot-enter 200ms cubic-bezier(.2,.75,.25,1)}
  .dshbot-scrim[open][data-leaving]{animation:dshbot-exit 130ms ease-in forwards}
  .dshbot-scrim[open][data-leaving]>*{animation:dshbot-out 130ms ease-in forwards;pointer-events:none}
}
@keyframes dshbot-fade{from{opacity:0}}
@keyframes dshbot-enter{from{transform:var(--dshbot-offset,translateY(10px))}}
@keyframes dshbot-exit{to{opacity:0}}
@keyframes dshbot-out{to{transform:var(--dshbot-offset,translateY(8px))}}
.dshbot-dialog{box-sizing:border-box;width:min(440px,100% - 24px);max-height:calc(100% - 24px);overflow-y:auto;overscroll-behavior:contain;display:grid;grid-template-columns:minmax(0,1fr);gap:14px;padding:18px;border-radius:22px;border:1px solid var(--dot-line);background:var(--dot-surface,Canvas);color:var(--dot-ink,CanvasText);box-shadow:0 20px 60px rgba(0,0,0,.28)}
.dshbot-dialog-head{display:flex;align-items:center;justify-content:space-between}
.dshbot-config{grid-template-rows:minmax(0,1fr) auto;overflow:hidden;gap:0;padding:0}
.dshbot-config-body{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;overflow-y:auto;overscroll-behavior:contain;padding:18px}
.dshbot-field{display:grid;grid-template-columns:minmax(0,1fr);gap:6px;min-width:0}
.dshbot-config-body details>summary{font-size:14px;cursor:pointer}
.dshbot-config-body details[open]>summary{margin-bottom:12px}
.dshbot-config textarea{min-width:0;box-sizing:border-box;width:100%}
.dshbot-name input{min-width:0;box-sizing:border-box;font:inherit;padding:8px 11px;border-radius:9px;color:inherit}
.dshbot-dialog-actions{display:flex;gap:10px;align-items:center;padding:12px 18px;border-top:1px solid color-mix(in srgb,currentColor 10%,transparent)}
.dshbot-dialog-actions button{flex-shrink:0}
.dshbot-grow{flex:1}
.dshbot-activity-pick{display:flex;align-items:center;min-width:0;margin-left:auto;flex:0 1 auto}
.dshbot-activity-pick select{font:inherit;font-size:12.5px;font-weight:500;max-width:170px;min-width:0;background:var(--dot-surface);border:1px solid var(--dot-line);border-radius:9999px;padding:6px 12px;color:inherit;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.05)}
.dshbot-msg-row{display:flex;align-items:flex-end;gap:6px;width:100%}
.dshbot-msg-col{display:flex;flex-direction:column;gap:4px;max-width:min(calc(100% * .82),82%);min-width:0}
.dshbot-msg-row.is-user .dshbot-msg-col{align-items:flex-end}
.dshbot-msg-row .dshbot-msg-col .dshbot-msg{max-width:100%}
.dshbot-act-tag{align-self:flex-start;border:1px solid var(--dot-line);background:var(--dot-elevated);color:var(--dot-muted);font:inherit;font-size:11px;font-weight:500;line-height:1.2;padding:2px 8px;border-radius:9999px;cursor:pointer}
.dshbot-msg-row.is-user .dshbot-act-tag{align-self:flex-end}
.dshbot-act-tag:hover{background:var(--dot-soft);color:var(--dot-ink)}
.dshbot-task-act{display:inline-block;margin-right:6px;padding:1px 6px;border-radius:9999px;background:color-mix(in oklab,currentColor 8%,transparent);font-size:10.5px;font-weight:500;color:var(--dot-ink)}
.dshbot-msg-row.is-user{flex-direction:row-reverse}
.dshbot-msg-row .dshbot-msg{margin-left:0}
.dshbot-reply-btn{flex:none;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;opacity:0;padding:4px 6px;border-radius:6px;cursor:pointer}
.dshbot-msg-row:hover .dshbot-reply-btn,.dshbot-reply-btn:focus-visible{opacity:.65}
.dshbot-reply-btn:hover{background:color-mix(in oklab,currentColor 8%,transparent);opacity:1}
.dshbot-quote{border-left:3px solid color-mix(in oklab,currentColor 35%,transparent);padding:2px 0 2px 8px;margin-bottom:6px;font-size:.9em;opacity:.7;white-space:normal;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;max-width:100%}
.dshbot-reply-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;padding:7px 10px;border-radius:14px;background:light-dark(#f3f4f6,#232325);font-size:12px;min-width:0;max-width:100%;box-sizing:border-box;overflow:hidden}
.dshbot-reply-text{display:flex;align-items:baseline;gap:6px;min-width:0;flex:1 1 160px;overflow:hidden;white-space:nowrap}
.dshbot-reply-text strong{flex:none}
.dshbot-reply-text span{min-width:0;overflow:hidden;text-overflow:ellipsis;opacity:.75}
.dshbot-reply-activity{display:flex;align-items:center;gap:4px;flex:none;margin-left:auto}
.dshbot-reply-activity span{opacity:.65}
.dshbot-reply-activity select{font:inherit;background:light-dark(#fff,#17171a);border:1px solid var(--dot-line);border-radius:8px;padding:3px 6px;color:inherit;max-width:130px}
.dshbot-reply-cancel{flex:none;border:0;background:transparent;color:inherit;font-size:16px;line-height:1;cursor:pointer;padding:2px 5px;border-radius:6px;opacity:.65}
.dshbot-reply-cancel:hover{background:color-mix(in oklab,currentColor 8%,transparent);opacity:1}
.dshbot-schedule-activity{display:flex;align-items:center;gap:8px;font-size:13px}
.dshbot-schedule-activity select{flex:1;min-width:0}
.dshbot-activity-manage{display:grid;gap:8px;padding:0 4px 10px}
.dshbot-activity-list{display:flex;flex-wrap:wrap;gap:6px}
.dshbot-activity-chip{border:1px solid var(--dot-line);background:var(--soft);color:inherit;font:inherit;font-size:12.5px;padding:6px 12px;border-radius:9999px;cursor:pointer}
.dshbot-activity-chip.is-on{background:var(--dot-cta-bg);border-color:transparent;color:var(--dot-cta-ink)}
.dshbot-activity-edit{display:flex;gap:6px;align-items:center}
.dshbot-activity-edit input{flex:1;min-width:0;font:inherit;font-size:13px;background:var(--soft);border:0;border-radius:9px;padding:7px 9px;color:inherit}
`

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'dshbot', order: 25, label: () => 'Dot 管理',
        }, Management))
        const layoutOf = () => ctx.get('layout')
        void loadProfile().catch(() => {})
        ctx.effect(() => presence())
        const toggle = (event, active) => {
          const layout = layoutOf()
          if (!layout) return
          event.preventDefault()
          event.stopPropagation()
          try { layout.selectPanel(active ? null : PANEL_ID) } catch { /* ignore */ }
        }

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          label: 'DshbOT',
        }, (props) => h('span', {
          className: 'dshbot-glyph',
          onClick: (event) => toggle(event, props.active),
        }, h('svg', {
          width: props.size ?? 16,
          height: props.size ?? 16,
          viewBox: '0 0 16 16',
          'aria-hidden': 'true',
          focusable: 'false',
        },
          h('circle', { cx: 3.2, cy: 8, r: 1.7, fill: 'currentColor' }),
          h('circle', { cx: 8, cy: 8, r: 1.7, fill: 'currentColor' }),
          h('circle', { cx: 12.8, cy: 8, r: 1.7, fill: 'currentColor' })))))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, () => h(React.Fragment, null, h('style', null, CSS), h(DshbotPage))))
      },
    }
  },
})
