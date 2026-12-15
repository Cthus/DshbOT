/**
 * dshbot — browser half.
 *
 * One permanent Dot backed by the native DSH conversation.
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

    async function api(path, body) {
      const response = await fetch(`/dshbot-api${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
      return data
    }

    const faces = ['🤖', '👻', '🐥', '🪐', '🦊', '🐸', '🎧', '🐳', '😎', '🔎']
    function Face({ value }) {
      if (value && value !== '🤖' && value !== '●') return h('span', { className: 'dshbot-face' }, value)
      return h('span', { className: 'dshbot-face dshbot-bot', 'aria-hidden': true }, h('i', null, '›_'))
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
        ['运行模式', !state ? '读取中…' : state.serverMode ? '服务器常驻' : '随 DSH 运行'],
        ['会话状态', failure ? '未知' : !dot ? '读取中…' : dot.running ? '执行中' : dot.attached ? '在线 · 空闲' : '未连接'],
        ['最近检查', !state ? '读取中…' : time(state.lastCheckAt)],
      ]
      return h(React.Fragment, null,
        h('div', { className: 'dshbot-status' }, rows.map(([label, value]) =>
          h('div', { key: label }, h('span', null, label), h('strong', null, value)))),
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

    function DotSettings({ dot, onSave, onReconnect, onClose }) {
      const savedMailbox = dot.mailbox || {}
      const [draft, setDraft] = React.useState({
        id: dot.id,
        name: dot.name,
        emoji: !dot.emoji || dot.emoji === '●' ? '🤖' : dot.emoji,
        greet: dot.greet !== false,
        chat: dot.chat !== false,
        browser: dot.browser === true,
        routine: dot.routine || { enabled: false, time: '09:00', prompt: '' },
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
      const routine = patch => setDraft(current => ({ ...current, routine: { ...current.routine, ...patch } }))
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
          })))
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
      return h(Overlay, { label: 'Dot 设置', onClose }, dismiss =>
        h('div', { className: 'dshbot-dialog dshbot-config' },
          h('div', { className: 'dshbot-config-body' },
            h('strong', null, 'Dot 设置'),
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
            toggle('上线问候', draft.greet, greet => set({ greet })),
            toggle('空闲闲聊', draft.chat, chat => set({ chat })),
            toggle('云浏览器', draft.browser === true, browser => set({ browser })),
            toggle('每日定时任务', draft.routine.enabled, enabled => routine({ enabled })),
            draft.routine.enabled && h(React.Fragment, null,
              h('input', { type: 'time', 'aria-label': '执行时间', value: draft.routine.time, onChange: event => routine({ time: event.target.value }) }),
              h('textarea', { rows: 3, maxLength: 2000, 'aria-label': '任务内容', placeholder: '任务内容',
                value: draft.routine.prompt, onChange: event => routine({ prompt: event.target.value }) })),
            h('details', { className: 'dshbot-section' },
              h('summary', null, '长期记忆', h('span', { className: 'dshbot-muted' }, ' · 只在说「记住」时写入')),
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
              h('button', { className: 'dshbot-ghost', onClick: onReconnect }, '重新连接会话')),
          ),
          h('div', { className: 'dshbot-dialog-actions' }, h('span', { className: 'dshbot-grow' }),
            failure && h('div', { className: 'dshbot-error', role: 'alert' }, failure),
            h('button', { className: 'dshbot-ghost', onClick: dismiss }, '取消'),
            h('button', { className: 'dshbot-primary', disabled: busy || draft.name.trim() === '', onClick: save }, busy ? '保存中…' : '保存'))))
    }

    // The Dot owns its conversation. The page renders the Turns from the
    // plugin's own endpoints (`/conversation` seeds the mirror, `/recent`
    // streams the live turn, `/message` sends), so the chat never embeds or
    // depends on whichever DSH Session the client currently has selected.
    function DotChat({ dot, attempt }) {
      const [rows, setRows] = React.useState([])
      const [pending, setPending] = React.useState([])
      const [running, setRunning] = React.useState(false)
      const [streaming, setStreaming] = React.useState('')
      const [cached, setCached] = React.useState(false)
      const [offline, setOffline] = React.useState(false)
      const [loaded, setLoaded] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const [sending, setSending] = React.useState(false)
      const [stopping, setStopping] = React.useState(false)
      const [answering, setAnswering] = React.useState(false)
      const [ask, setAsk] = React.useState(null)
      const [answerDraft, setAnswerDraft] = React.useState('')
      const [failure, setFailure] = React.useState('')
      const thread = React.useRef(null)
      const pinned = React.useRef(true)

      React.useEffect(() => {
        let disposed = false
        let timer, seq
        let failures = 0
        let live = []
        async function seed() {
          try {
            const data = await api('/conversation?dotId=' + encodeURIComponent(dot.id))
            if (disposed) return
            setLoaded(true)
            if (Array.isArray(data.rows) && data.rows.length > 0) {
              live = data.rows
              setRows(current => (current.length > 0 ? current : data.rows))
            }
            setCached(data.cached === true)
          } catch { /* the live poll below retries */ }
        }
        async function sync() {
          try {
            if (!document.hidden) {
              const data = await api('/recent' + (seq == null ? '' : '?seq=' + seq))
              if (disposed) return
              failures = 0
              setOffline(false)
              setLoaded(true)
              if (data.rows) {
                live = data.rows
                setRows(data.rows)
              }
              if (data.seq === null) seq = null
              else if (Number.isInteger(data.seq)) seq = data.seq
              setCached(data.cached === true)
              setRunning(data.running === true)
              setStreaming(typeof data.streaming === 'string' ? data.streaming : '')
              setAsk(data.ask ?? null)
              setPending(list => (list.length === 0 ? list : list.filter(item =>
                !live.some(row => (row.messages || []).some(message => message.role === 'user' && message.text === item.text)))))
            }
          } catch {
            if (!disposed && ++failures >= 2) setOffline(true)
          } finally {
            if (!disposed) timer = setTimeout(sync, 1000)
          }
        }
        void seed()
        timer = setTimeout(sync, 300)
        return () => { disposed = true; clearTimeout(timer) }
      }, [dot.id, attempt])

      React.useLayoutEffect(() => {
        const node = thread.current
        if (node && pinned.current) node.scrollTop = node.scrollHeight
      }, [rows, pending, streaming, ask])

      const send = async () => {
        const text = draft.trim()
        if (text === '' || sending) return
        setSending(true)
        setFailure('')
        try {
          await api('/message', { dotId: dot.id, text })
          setDraft('')
          const item = { key: 'pending-' + Math.random().toString(36).slice(2), text }
          pinned.current = true
          setPending(list => [...list, item])
          setTimeout(() => setPending(list => list.filter(entry => entry.key !== item.key)), 20000)
        } catch (error) {
          setFailure(error.message)
        } finally {
          setSending(false)
        }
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

      const messages = rows.slice().reverse().flatMap(row => (row.messages || []).map((message, index) => ({
        key: String(row.id) + ':' + message.role + ':' + index, role: message.role, text: message.text,
      })))
      const latest = rows[0]
      const stream = streaming.trim()
      const last = messages[messages.length - 1]
      const showStream = running && stream !== '' && !(last?.role === 'assistant' && last.text.trim() === stream)
      const hint = running
        ? (latest?.tool ? '正在处理 · ' + latest.tool + ' · 已调用工具 ' + latest.steps + ' 次' : '正在回复…')
        : latest?.status === 'blocked' ? '消息未送达：Dot 的会话被归档，已自动恢复，请重新发送。'
          : latest?.status === 'error' && !latest.reply ? '本轮执行失败，未收到回复。'
            : cached ? '显示本地缓存 · 正在重连会话…' : ''

      return h('div', { className: 'dshbot-native' },
        h('div', {
          className: 'dshbot-thread', ref: thread, role: 'log', 'aria-live': 'polite', 'aria-label': 'Dot 对话',
          onScroll: event => {
            const node = event.currentTarget
            pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80
          },
        },
          h('div', { className: 'dshbot-thread-inner' },
            messages.map(message => h('div', { key: message.key, className: 'dshbot-msg is-' + message.role },
              message.role === 'assistant' ? h(MarkdownText, { text: message.text, labels }) : message.text)),
            pending.map(message => h('div', { key: message.key, className: 'dshbot-msg is-user' }, message.text)),
            showStream && h('div', { key: 'stream', className: 'dshbot-msg is-assistant' },
              h(MarkdownText, { text: stream, labels })),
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
            hint && h('div', { className: 'dshbot-empty' }, hint),
            failure && h('div', { className: 'dshbot-error', role: 'alert' }, failure),
            offline && h('div', { className: 'dshbot-error' }, '消息同步中断，正在重连…'),
            !loaded && messages.length === 0 && h('p', { className: 'dshbot-empty' }, '正在打开会话…'))),
        h('form', {
          className: 'dshbot-composer',
          onSubmit: event => { event.preventDefault(); void send() },
        },
          h('textarea', {
            className: 'dshbot-input', rows: 1, value: draft, disabled: sending,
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
            disabled: sending || draft.trim() === '',
          }, sending ? '…' : '发送')))
    }

    function Icon({ name }) {
      const paths = {
        history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l-3 2',
        browser: 'M4 5h16a1 1 0 0 1 1 1v13H3V6a1 1 0 0 1 1-1M3 9h18M7 5v4',
        settings: 'M3 6h9m6 0h3M3 18h3m6 0h9M18 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M12 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
        mail: 'M3 5h18v14H3zM3 5l9 7 9-7',
        close: 'M6 6l12 12M6 18 18 6',
        down: 'M6 9l6 6 6-6',
      }
      return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('path', { d: paths[name], fill: 'none', stroke: 'currentColor', strokeWidth: 1.65,
          strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function Activity({ onClose }) {
      const [data, setData] = React.useState(null)
      const [failed, setFailed] = React.useState(false)
      const [filter, setFilter] = React.useState('all')
      React.useEffect(() => {
        let disposed = false
        let timer
        async function refresh() {
          try {
            const result = await api('/activity')
            if (!disposed) { setData(result); setFailed(false) }
          } catch { if (!disposed) setFailed(true) }
          if (!disposed) timer = setTimeout(refresh, 5000)
        }
        void refresh()
        return () => { disposed = true; clearTimeout(timer) }
      }, [])
      const date = time => new Date(time).toLocaleDateString('zh-CN', { timeZone: data.timeZone })
      const statuses = { completed: '已完成', running: '执行中', blocked: '需要输入', aborted: '已停止', error: '失败', interrupted: '已中断' }
      const stepStatus = { pending: '待做', in_progress: '进行中', completed: '完成', running: '进行中', done: '完成', error: '失败', interrupted: '中断' }
      let day = ''
      const rows = (data?.rows || []).filter(item => filter === 'all' || (filter === 'scheduled'
        ? item.title.startsWith('（定时任务）') : item.status !== 'completed'))
      return h('div', { className: 'dshbot-activity' },
        h('div', { className: 'dshbot-dialog-head' }, h('h2', null, '活动'),
          h('button', { className: 'dshbot-icon', title: '关闭活动', onClick: onClose }, h(Icon, { name: 'close' }))),
        h('div', { className: 'dshbot-filters', role: 'group', 'aria-label': '筛选活动' },
          Object.entries({ all: '全部', scheduled: '定时任务', pending: '未完成' }).map(([key, label]) =>
            h('button', { key, 'aria-pressed': filter === key, onClick: () => setFilter(key) }, label))),
        failed && h('p', { role: 'alert' }, '无法刷新，稍后自动重试'),
        !rows.length && !failed && h('p', { className: 'dshbot-empty' }, data ? '暂无匹配的活动' : '正在加载…'),
        rows.map(item => {
          const stamp = date(item.at)
          const heading = day !== stamp
          day = stamp
          const title = item.title.replace(/^（定时任务）\s*/, '') || '会话'
          const status = statuses[item.status] ?? '未完成'
          const time = new Date(item.at).toLocaleTimeString('zh-CN', { timeZone: data.timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
          const preview = (item.reply || item.tool || '').replace(/\[([^\]]+)\]\([^)]*(?:\)|$)/g, '$1')
            .replace(/(\*\*|\x60|^#{1,6} )/gm, '').replace(/\s+/g, ' ').trim()
          return h(React.Fragment, { key: item.id },
            heading && h('h3', null, stamp === date(Date.now()) ? '今天' : stamp),
            h('details', { 'data-status': item.status },
              h('summary', null,
                h('span', { className: 'dshbot-meta' }, h('time', null, time), status,
                  item.title.startsWith('（定时任务）') && ' · 定时任务', h(Icon, { name: 'down' })),
                h('b', null, title), preview && h('small', null, preview)),
              h('div', { className: 'dshbot-detail' },
                item.reply && h(MarkdownText, { text: item.reply, labels }),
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
        try { done(await action()) }
        catch (error) { setFailure(error.message) }
        finally { setBusy(false) }
      }
      const send = () => run(
        () => api('/mailbox/send', { dotId: dot.id, to, subject, text }),
        result => { apply(result); setNote('已发送'); setSubject(''); setText('') })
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
              h('small', { className: 'dshbot-muted' }, (message.direction === 'in' ? '来信' : '已发送')
                + ' · ' + new Date(message.at).toLocaleString('zh-CN', { timeZone: zone, hour12: false }))))))
    }

    function BrowserScreen({ frame, busy, act }) {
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

    function CloudBrowser({ dot, onClose }) {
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
      const input = (value, change, placeholder, label, submit, secret = false) =>
        h('form', { className: 'dshbot-browser-form', onSubmit: event => { event.preventDefault(); if (value) void submit() } },
          h('input', {
            type: secret ? 'password' : 'text', autoComplete: 'off', autoCapitalize: 'off',
            value, placeholder, disabled: busy, 'aria-label': placeholder,
            onChange: event => change(event.target.value),
          }),
          h('button', { type: 'submit', className: 'dshbot-primary', disabled: busy || !value }, label))
      return h('div', { className: 'dshbot-browser-panel' },
        h('div', { className: 'dshbot-dialog-head' }, h('h2', null, '云浏览器'),
          h('button', { className: 'dshbot-icon', title: '关闭云浏览器', onClick: onClose }, h(Icon, { name: 'close' }))),
        h('div', { className: 'dshbot-browser-bar' },
          h('strong', null, frame?.image ? (manual ? '你正在接管' : 'Dot 可操作') : frame?.closed ? '浏览器已休眠' : '连接云浏览器'),
          frame?.image
            ? button(manual ? (frame.takeover ? '交还并继续任务' : '交还给 Dot') : '我要接管',
              manual ? 'give' : 'take', { requestId: frame.takeover?.id }, true)
            : button('打开', 'open'),
          frame?.image && !frame.takeover && button('休眠', 'close')),
        frame?.takeover && h('div', { className: 'dshbot-decision' },
          h('strong', null, 'Dot 正在等待你操作'),
          h('p', null, frame.takeover.reason),
          h('small', null, '请核对网址，在网页上完成操作后交还。不要把密码或验证码发到聊天里。')),
        error && h('div', { className: 'dshbot-error', role: 'alert' }, error),
        frame?.image && h(React.Fragment, null,
          frame.tabList?.length > 1 && h('div', { className: 'dshbot-browser-tabs' },
            h('select', {
              value: frame.tabList[frame.tab]?.id ?? '', disabled: !manual || busy, 'aria-label': '切换标签页',
              onChange: event => void act('tab', { tabId: event.target.value }),
            }, frame.tabList.map(({ id, host, title }, index) => h('option', { key: id, value: id },
              `${index + 1}/${frame.tabs} · ${host || '空白页'}${title ? ' · ' + title : ''}`)))),
          h('div', { className: 'dshbot-browser-url', dir: 'ltr' }, frame.url || 'about:blank'),
          manual && input(address, setAddress, '输入网址', '前往', () =>
            act('goto', { text: address.includes('://') ? address.trim() : 'https://' + address.trim() })),
          h(BrowserScreen, { key: frame.document, frame, busy, act }),
          manual && h('div', { className: 'dshbot-browser-actions' },
            button('后退', 'back'), button('前进', 'forward'), button('刷新', 'reload'),
            button('上滚', 'scroll', { y: -530 }), button('下滚', 'scroll', { y: 530 }),
            ...['Tab', 'Backspace', 'Enter', 'Escape'].map(text => button(text, 'key', { text }))),
          manual && input(entry, setEntry, '点选网页输入框后在这里输入', '输入', async () => {
            if (await act('type', { text: entry })) setEntry('')
          }, true),
          h('small', { className: 'dshbot-browser-note' },
            frame.takeover ? '交还后，Dot 将在原任务中继续。'
              : manual ? '接管期间 Dot 的浏览器工具暂停。交还后 Dot 会继续处理。'
                : '登录前请先接管。交还后 Dot 能访问已登录的网页。')))
    }

    function DotSession({ dot, onSave }) {
      const [panel, setPanel] = React.useState('')
      const [prefs, setPrefs] = React.useState(false)
      const trigger = React.useRef(null)
      const sidebar = React.useRef(null)
      const closePanel = () => {
        setPanel('')
        trigger.current?.focus()
      }
      React.useLayoutEffect(() => {
        if (panel) sidebar.current?.focus()
      }, [panel])
      React.useEffect(() => {
        function escape(event) {
          if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return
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
        setPanel(panel === name ? '' : name)
      }
      const [attempt, retry] = React.useReducer(n => n + 1, 0)
      React.useEffect(() => {
        // Resume the Dot's session on the Host; the page polls regardless.
        api('/open', { dotId: dot.id }).catch(() => {})
      }, [dot.id, attempt])
      return h(React.Fragment, null, h('section', { className: 'dshbot-chat' },
        h('header', { className: 'dshbot-chat-head' },
          h('button', { className: 'dshbot-profile', title: 'Dot 设置', 'aria-haspopup': 'dialog', onClick: () => setPrefs(true) },
            h(Face, { value: dot.emoji }), h('strong', null, dot.name)),
          h('div', { className: 'dshbot-tools' },
            action('history', '活动', toggle('activity'), panel === 'activity'),
            dot.browser && action('browser', '云浏览器', toggle('browser'), panel === 'browser'),
            action('mail', '独立邮箱', toggle('mail'), panel === 'mail'),
            action('settings', 'Dot 设置', () => setPrefs(true)))),
        h(DotChat, { dot, attempt })),
        prefs && h(DotSettings, {
          dot,
          onSave: async payload => { await onSave(payload); setPrefs(false) },
          onReconnect: () => { retry(); setPrefs(false) },
          onClose: () => setPrefs(false),
        }),
        panel && h('aside', { className: 'dshbot-side', ref: sidebar, tabIndex: -1,
          'aria-label': panel === 'mail' ? '独立邮箱' : panel === 'browser' ? '云浏览器' : '活动' },
          panel === 'mail' ? h(Mailbox, { dot, onClose: closePanel })
            : panel === 'browser' ? h(CloudBrowser, { dot, onClose: closePanel })
              : h(Activity, { onClose: closePanel })))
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
            row('运行模式', state.serverMode ? '服务器常驻' : '随 DSH 运行'),
            row('会话状态', failure ? '未知' : dot.running ? '执行中' : dot.attached ? '在线 · 空闲' : '未连接'),
            row('插件启动', time(state.startedAt)), row('最近检查', time(state.lastCheckAt)),
            row('定时时区', state.timeZone), row('插件版本', state.version)),
          state.recoveryError && h('div', { className: 'dshbot-error' }, state.recoveryError)))
    }

    function DshbotPage() {
      const [dot, setDot] = React.useState(null)
      const [failure, setFailure] = React.useState('')
      const [attempt, retry] = React.useReducer(n => n + 1, 0)
      React.useEffect(() => {
        let disposed = false
        setFailure('')
        api('/state').then(({ dots }) => {
          if (!dots?.[0]) throw new Error('无法读取 Dot')
          if (!disposed) setDot(dots[0])
        }).catch(err => { if (!disposed) setFailure(err.message) })
        return () => { disposed = true }
      }, [attempt])

      const saveDot = async payload => {
        const result = await api('/dot/save', payload)
        setDot(result.dot)
      }

      return h('div', { className: 'dshbot-page' },
        dot ? h(DotSession, { dot, onSave: saveDot })
          : h('div', { className: 'dshbot-blank' }, failure
            ? h('div', { role: 'alert' }, failure, h('button', { className: 'dshbot-ghost', onClick: retry }, '重试'))
            : '正在加载…'))
    }

    const CSS = `
.dshbot-management{padding:12px 22px 32px;max-width:760px;box-sizing:border-box;overflow:auto;height:100%;font-size:13px}
.dshbot-management h2{font-size:18px}
.dshbot-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:16px;padding:16px;border:1px solid color-mix(in oklab,currentColor 15%,transparent);border-radius:12px}
.dshbot-stat{display:grid;gap:5px}
.dshbot-stat span{font-size:12px;opacity:.65}
.dshbot-glyph{display:inline-flex;align-items:center;justify-content:center;border-radius:8px;padding:5px;cursor:pointer;color:inherit;opacity:.72}
.dshbot-glyph:hover{opacity:1;background:color-mix(in oklab,currentColor 8%,transparent)}
.dshbot-page{display:flex;height:100%;min-height:0;color:inherit;position:relative;isolation:isolate;container:dshbot / inline-size}
.dshbot-chat{display:grid;flex:1;container:chat / inline-size;grid-template-rows:auto minmax(0,1fr);min-height:0;min-width:0}
.dshbot-chat{--dot-card:light-dark(#f3f4f6,#212123);--dot-line:light-dark(#00000012,#ffffff12);background:var(--dsw-alias-bg-base,light-dark(#fff,#101012));color:var(--dsw-alias-label-primary,light-dark(#232429,#dedee1))}
.dshbot-chat-head{position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;box-sizing:border-box;min-height:48px;padding:8px max(16px,calc(50% - 374px));border-bottom:.5px solid var(--dot-line)}
.dshbot-profile,.dshbot-history,.dshbot-faces button{border:0;background:transparent;color:inherit;font:inherit;cursor:pointer}
.dshbot-profile,.dshbot-history{display:flex;align-items:center;border-radius:8px;padding:0}
.dshbot-profile{gap:8px;max-width:100%;min-width:0}
.dshbot-profile .dshbot-face{font-size:24px;flex:none}
.dshbot-profile strong{box-sizing:border-box;max-width:100%;font-size:15px;line-height:22px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshbot-tools{display:flex;flex:none;gap:2px;-webkit-app-region:no-drag}
.dshbot-tools button,.dshbot-filters button{font:inherit;background:none;border:0;color:inherit;cursor:pointer}
.dshbot-tools button{display:grid;place-items:center;width:30px;height:30px;border-radius:8px;padding:0;opacity:.72}
.dshbot-tools button:hover,.dshbot-tools button[aria-expanded=true]{background:color-mix(in oklab,currentColor 8%,transparent);opacity:1}
.dshbot-switch{display:flex;align-items:center;justify-content:space-between}
.dshbot-switch input{appearance:none;margin:0;padding:3px;background:#8886;border-radius:20px;width:34px;cursor:pointer}
.dshbot-switch input:before{content:"";display:block;background:white;border-radius:50%;width:14px;height:14px}
.dshbot-switch input:checked{background:#4378f3}
.dshbot-switch input:checked:before{transform:translateX(14px)}
.dshbot-config textarea,.dshbot-config input[type=time]{font:inherit;resize:vertical;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:10px;padding:10px;color:inherit}
.dshbot-config .dshbot-mail-grid input,.dshbot-config select{font:inherit;box-sizing:border-box;width:100%;min-width:0;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:10px;padding:10px;color:inherit}
.dshbot-config input[type=email],.dshbot-config input[type=password]{font:inherit;box-sizing:border-box;width:100%;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:10px;padding:10px;color:inherit}
.dshbot-mail-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px}
.dshbot-mail-server{display:grid;gap:7px}
.dshbot-mail-server strong{font-size:13px;font-weight:600}
.dshbot-mail-actions{display:flex;flex-wrap:wrap;gap:8px}
.dshbot-mail-note{font-size:12px;line-height:1.5;opacity:.7;overflow-wrap:anywhere}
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
.dshbot-side{--surface:light-dark(#fff,#161618);--soft:light-dark(#f3f3f5,#232325);--muted:light-dark(#696970,#a0a0a7);background:var(--surface);color:light-dark(#222226,#ededee);border-left:1px solid light-dark(#eee,#28282b);width:clamp(315px,29cqw,390px);box-sizing:border-box;min-height:0;outline:none;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;z-index:5}
@container dshbot (max-width:840px){
  .dshbot-chat:has(~ .dshbot-side){visibility:hidden}
  .dshbot-side{position:absolute;inset:0;width:100%;border:0}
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
.dshbot-browser-viewport{width:100%;max-height:48vh;overflow:auto;border-radius:10px;background:#fff;border:1px solid color-mix(in oklab,currentColor 15%,transparent);overscroll-behavior:contain}
.dshbot-browser-screen{display:block;width:100%;height:auto;aspect-ratio:8/5;user-select:none;-webkit-touch-callout:none}
.dshbot-browser-actions{display:flex;flex-wrap:wrap;gap:6px;padding:8px 0}
.dshbot-browser-note{display:block;font-size:12px;line-height:1.5;color:var(--muted);overflow-wrap:anywhere}
.dshbot-decision{display:grid;gap:8px;margin:0 0 10px;padding:12px;border-radius:12px;border:1px solid color-mix(in oklab,#4d6bfe 40%,transparent);background:color-mix(in oklab,#4d6bfe 7%,transparent)}
.dshbot-decision p{margin:0;overflow-wrap:anywhere}
.dshbot-decision small{font-size:12px;line-height:1.5;opacity:.65}
.dshbot-activity h3{margin:21px 10px 4px;font-size:13px;color:var(--muted);font-weight:500}
.dshbot-filters{position:sticky;top:0;background:var(--surface);padding:4px 6px;display:flex;gap:4px;z-index:1}
.dshbot-filters button{border-radius:18px;padding:6px 13px;color:var(--muted);font-size:13px}
.dshbot-filters button:hover,.dshbot-filters button[aria-pressed=true]{background:var(--soft);color:inherit}
.dshbot-activity details{border-radius:14px;margin-block:3px}
.dshbot-activity details:hover,.dshbot-activity details[open]{background:var(--soft)}
.dshbot-activity summary{display:grid;gap:5px;padding:12px 11px;cursor:pointer;list-style:none;line-height:1.5}
.dshbot-meta{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--muted)}
.dshbot-meta time{font-variant-numeric:tabular-nums;order:-2;margin-right:4px}
.dshbot-meta:before{content:"";order:-1;width:6px;height:6px;border-radius:50%;background:#e6a342}
[data-status=completed] .dshbot-meta:before{background:#45b68b}
[data-status=error] .dshbot-meta:before{background:#ee6666}
[data-status=running] .dshbot-meta:before{background:#6995ff}
.dshbot-meta svg{margin-left:auto;width:15px}
.dshbot-activity details[open] .dshbot-meta svg{transform:rotate(180deg)}
.dshbot-activity summary b{font-size:15px;font-weight:550;overflow-wrap:anywhere}
.dshbot-activity summary small,.dshbot-detail small{color:var(--muted);font-size:13px}
.dshbot-activity details:not([open]) summary :is(b,small){display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
.dshbot-activity details[open] summary small{display:none}
.dshbot-detail{padding:0 12px 14px;font-size:14px;line-height:1.6;overflow:auto;overflow-wrap:anywhere}
.dshbot-detail small{display:block;margin-top:12px}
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
}
.dshbot-native{display:grid;grid-template-rows:minmax(0,1fr) auto;min-width:0;min-height:0;width:100%;height:100%}
.dshbot-thread{overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:16px 0 8px}
.dshbot-thread-inner{display:grid;gap:12px;width:min(calc(100% - 32px),748px);margin-inline:auto;overflow-wrap:anywhere}
.dshbot-msg{font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));width:fit-content;max-width:min(calc(100% * .82),82%);padding:10px 16px;border-radius:var(--dsw-radius-xl,16px);overflow-wrap:anywhere}
.dshbot-msg>:first-child{margin-top:0}
.dshbot-msg>:last-child{margin-bottom:0}
.dshbot-msg.is-assistant{background:light-dark(#f2f3f5,#242428);border-bottom-left-radius:6px}
.dshbot-msg.is-assistant pre{max-width:100%;overflow:auto}
.dshbot-msg.is-user{margin-left:auto;white-space:pre-wrap;background:var(--dsw-specific-bubble,light-dark(#e7efff,#29354b));border-bottom-right-radius:6px}
.dshbot-ask{display:grid;gap:8px;padding:12px 14px;border-radius:14px;border:1px solid color-mix(in oklab,#4d6bfe 36%,transparent);background:color-mix(in oklab,#4d6bfe 7%,transparent)}
.dshbot-ask>strong{font-size:13px}
.dshbot-ask>p{margin:0;font-size:14px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.dshbot-ask-options{display:flex;flex-wrap:wrap;gap:8px}
.dshbot-ask-form{display:flex;gap:8px}
.dshbot-ask-form input{flex:1;min-width:0;font:inherit;box-sizing:border-box;background:light-dark(#f5f5f7,#29292c);border:0;border-radius:9px;padding:8px 10px;color:inherit}
.dshbot-composer{display:flex;align-items:flex-end;gap:8px;box-sizing:border-box;width:min(calc(100% - 32px),748px);margin:4px auto 16px;padding:10px 10px 10px 14px;border:1px solid color-mix(in oklab,currentColor 14%,transparent);border-radius:16px;background:light-dark(#fff,#17171a)}
.dshbot-input{flex:1;min-width:0;field-sizing:content;min-height:22px;max-height:160px;resize:none;border:0;outline:none;background:transparent;color:inherit;font:inherit;line-height:1.5}
.dshbot-send{flex:none;border:0;border-radius:10px;padding:7px 14px;font:inherit;font-size:13px;font-weight:600;color:#fff;background:#4d6bfe;cursor:pointer}
.dshbot-send:disabled{opacity:.35;cursor:default}
.dshbot-stop{flex:none;border:1px solid color-mix(in oklab,currentColor 18%,transparent);border-radius:10px;padding:6px 11px;font:inherit;font-size:12px;color:inherit;background:transparent;cursor:pointer}
.dshbot-stop:disabled{opacity:.4;cursor:default}
.dshbot-blank{display:grid;place-items:center;opacity:.65}
.dshbot-primary{font:inherit;font-size:13px;font-weight:600;padding:9px 18px;border-radius:10px;border:none;background:#4d6bfe;color:#fff;cursor:pointer}
.dshbot-primary:disabled{opacity:.4;cursor:default}
.dshbot-ghost{font:inherit;font-size:12.5px;padding:6px 12px;border-radius:9px;background:transparent;border:1px solid color-mix(in oklab,currentColor 18%,transparent);color:inherit;cursor:pointer}
.dshbot-ghost:hover{background:color-mix(in oklab,currentColor 7%,transparent)}
.dshbot-icon{width:28px;height:28px;display:grid;place-items:center;border-radius:8px;border:none;background:transparent;color:inherit;font-size:15px;cursor:pointer;opacity:.75}
.dshbot-icon:hover{background:color-mix(in oklab,currentColor 9%,transparent);opacity:1}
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
.dshbot-dialog{box-sizing:border-box;width:min(440px,100% - 24px);max-height:calc(100% - 24px);overflow-y:auto;overscroll-behavior:contain;display:grid;grid-template-columns:minmax(0,1fr);gap:14px;padding:18px;border-radius:16px;background:Canvas;color:CanvasText;box-shadow:0 18px 50px #0002}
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
`

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'dshbot', order: 25, label: () => 'Dot 管理',
        }, Management))
        const layoutOf = () => ctx.get('layout')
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
