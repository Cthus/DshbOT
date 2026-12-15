/**
 * dsh-dots — browser half (v2).
 *
 * Borrowed patterns, named so the next reader can go look at them:
 * - unread badge + pinned runs ....... DS Bot pinned favourites, dsh-relay digests
 * - Dot memory editor ................ Grok Bot memory, Codync
 * - Routine editor ................... Grok Bot Routine
 * - talk to a Dot / continue a run ... Dots and Grok Bot conversation loop
 * - transcript peek .................. dsh-relay cycle digests
 */

window.__ModuleLoader__.load({
  id: 'dsh-dots',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const FileService = React.createContext(null)

    const T = {
      entry: 'Dots',
      title: 'Dots',
      subtitle: '有名字的 AI 同事 · 交代一句，它去做完',
      newDot: '新建 dot',
      name: '名字',
      emoji: '图标',
      brief: '职责与风格（作为任务前言）',
      memory: '记忆（每次派发都会带上，像它记得的事）',
      routine: '例行任务',
      routineEnable: '每天定时派发',
      routineTime: '时间（HH:MM）',
      routinePrompt: '到点要它做什么',
      save: '保存',
      cancel: '取消',
      settings: '设置',
      hideSettings: '收起设置',
      emptyDots: '还没有 dot。先创建一个，给它名字和职责。',
      emptyTasks: '还没有任务。在下面交代一件事。',
      taskTitle: '任务标题',
      taskPrompt: '要它做什么？',
      dispatch: '派发',
      dispatching: '派发中…',
      delete: '删除',
      close: '关闭',
      back: '← 返回对话',
      running: '进行中',
      done: '已完成',
      error: '失败',
      cancelled: '已取消',
      show: '展开',
      hide: '收起',
      noResult: '（没有文本结果）',
      taskHint: '每个任务会新建一个 Harness 会话，可在侧栏里查看全过程。',
      selectDot: '从左侧选择一个 dot',
      pin: '置顶',
      unpin: '取消置顶',
      follow: '接着说',
      followHint: '在同一个会话里继续，不重新开始',
      send: '发送',
      transcript: '过程',
      stop: '停止',
      unseen: '未读',
      fired: '上次例行：',
    }

    const STATUS_KEY = { running: 'running', done: 'done', error: 'error', cancelled: 'cancelled' }

    async function api(path, body) {
      const init = body === undefined
        ? { method: 'GET', credentials: 'same-origin' }
        : {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', ...(path === '/browser' ? { 'x-dots-browser': '1' } : {}),
              ...(path === '/telegram' ? { 'x-dots-telegram': '1' } : {}),
              ...(['/workflow','/schedule'].includes(path) ? { 'x-dots-workflow': '1' } : {}) },
            body: JSON.stringify(body),
          }
      const response = await fetch(`/dots-api${path}`, init)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
      return data
    }

    function when(timestamp) {
      if (typeof timestamp !== 'number') return ''
      const seconds = Math.round((Date.now() - timestamp) / 1000)
      if (seconds < 60) return '刚刚'
      if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`
      if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`
      return new Date(timestamp).toLocaleDateString()
    }

    function sortTasks(tasks) {
      return [...tasks].sort((left, right) => Number(right.pinned) - Number(left.pinned) || right.createdAt - left.createdAt)
    }

    function Note({ dot, note, refresh }) {
      const [draft, edit] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const change = async action => {
        setBusy(true)
        setError('')
        try {
          await api('/dot/note', { id: dot.id, noteId: note.id, action, text: draft ?? note.text })
          await refresh()
          edit(null)
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }
      const button = (label, onClick) => h('button', { type: 'button', className: 'dots-ghost', disabled: busy, onClick }, label)
      return h('div', { className: 'dots-note' },
        h('small', null, note.pending ? '待确认 · ' : '已记住 · ', note.title || '来自对话'),
        draft === null ? h('div', null, note.text) : h('textarea', { className: 'dots-textarea', value: draft,
          maxLength: 300, onChange: e => edit(e.target.value) }),
        h('div', { className: 'dots-controls' },
          (note.pending || draft !== null) && button(note.pending ? '确认记住' : '保存修改', () => change('save')),
          draft === null ? button('编辑', () => edit(note.text)) : button('取消编辑', () => edit(null)),
          button(note.pending ? '忽略' : '忘记', () => change('delete'))),
        error && h('div', { className: 'dots-error' }, error))
    }

    function TelegramSettings({ dot, bridge, refresh }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const enabled = bridge.dotIds.includes(dot.id)
      const status = { off: '未配置', invalid: '配置文件格式无效', ready: '已配置，尚未授权 Dot',
        connecting: '连接中', online: '在线', retry: '连接异常，正在重试', error: '配置未保存' }
      const hint = { 401: '请检查 Bot 令牌', 409: '请检查该 Bot 是否已配置 Webhook 或被其他程序轮询',
        403: '请先在 Telegram 与机器人开始对话', 429: '请求过快，稍后自动重试' }
      const update = async action => {
        setBusy(true)
        setError('')
        try {
          await api('/telegram', action === 'reload' ? { action } : { action, id: dot.id, enabled: !enabled })
          await refresh()
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
      }
      return h('details', { className: 'dots-log dots-telegram' },
        h('summary', null, 'Telegram 私聊 · ', enabled ? '已授权' : '未授权'),
        h('p', null, '连接状态 · ', status[bridge.status], bridge.account && ' · 账号 ' + bridge.account,
          hint[bridge.code] && ' · ' + hint[bridge.code],
          bridge.lastPoll && ' · ' + when(bridge.lastPoll)),
        h('p', null, '在主机的 $DSH_HOME/storages/dsh-dots/telegram.json 中填写专用 Bot 令牌和你的数字用户 ID，保存后重新读取。'),
        h('p', null, bridge.fileReturn ? '已开启文件取回。在私聊中发送 /files 任务编号 查看交付物。' :
          '文件取回已关闭。可在配置中添加 exportDir，填写专用导出文件夹的绝对路径。'),
        h('p', null, '私聊任务和共享工作流等待接管时会提醒你。可用 /takeovers 查询。' +
          (bridge.takeoverLinks ? '已开启 DSH 查看链接。' : '配置 webOrigin 为 DSH 的 HTTPS 根地址可附上查看链接。')),
        h('pre', { className: 'dots-pre' }, '{"token":"BOT_TOKEN","userId":"数字ID"}'),
        h('p', null, '授权后，该账号可以通过私聊调用此 Dot 的工具、记忆和云浏览器。私聊任务的结果将通过 Telegram 返回。'),
        h('div', { className: 'dots-controls' },
          h('button', { type: 'button', className: 'dots-ghost', disabled: busy,
            onClick: () => update('reload') }, '重新读取配置'),
          bridge.configured && h('button', { type: 'button', className: 'dots-primary', disabled: busy,
            onClick: () => update('grant') }, enabled ? '撤销私聊授权' : '授权此 Dot')),
        enabled && h('p', null, '向机器人发送 /dots 查看编号，/tasks 查看任务。授权和撤销立即生效。'),
        error && h('div', { className: 'dots-error' }, error))
    }

    function DotSettings({ dot, onSaved, onClose, telegram }) {
      const [form, setForm] = React.useState({
        name: dot.name,
        emoji: dot.emoji,
        brief: dot.brief,
        memory: dot.memory ?? '',
        suggest: !!dot.suggest,
        recall: !!dot.recall,
        browser: dot.browser === true,
        routineEnabled: dot.routine?.enabled === true,
        routineTime: dot.routine?.time ?? '09:00',
        routinePrompt: dot.routine?.prompt ?? '',
      })
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')

      const save = async () => {
        setBusy(true)
        setError('')
        try {
          await api('/dot', {
            id: dot.id,
            name: form.name,
            emoji: form.emoji,
            brief: form.brief,
            memory: form.memory,
            suggest: form.suggest,
            recall: form.recall,
            browser: form.browser,
            routine: {
              enabled: form.routineEnabled,
              time: form.routineTime,
              prompt: form.routinePrompt,
            },
          })
          await onSaved()
          onClose()
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'dots-settings' },
        error === '' ? null : h('div', { className: 'dots-error' }, error),
        h('label', { className: 'dots-label' }, T.name,
          h('input', {
            className: 'dots-input',
            value: form.name,
            onChange: (event) => setForm({ ...form, name: event.target.value }),
          })),
        h('label', { className: 'dots-label' }, T.emoji,
          h('input', {
            className: 'dots-input',
            value: form.emoji,
            maxLength: 8,
            onChange: (event) => setForm({ ...form, emoji: event.target.value }),
          })),
        h('label', { className: 'dots-label' }, T.brief,
          h('textarea', {
            className: 'dots-textarea',
            rows: 3,
            value: form.brief,
            onChange: (event) => setForm({ ...form, brief: event.target.value }),
          })),
        h('label', { className: 'dots-label' }, T.memory,
          h('textarea', {
            className: 'dots-textarea',
            rows: 3,
            value: form.memory,
            placeholder: '例如：我每周五写周报；称呼我「老板」；回答先给结论。',
            onChange: (event) => setForm({ ...form, memory: event.target.value }),
          })),
        h('small', null, '在任务或追问中单独写一行「记住：周报先写结论」，下个任务会自动带上。请勿填写敏感信息。'),
        telegram && h(TelegramSettings, { dot, bridge: telegram, refresh: onSaved }),
        h('label', { className: 'dots-check' },
          h('input', { type: 'checkbox', checked: form.suggest, onChange: e => setForm({ ...form, suggest: e.target.checked }) }),
          '从「我偏好」「以后请」等表达中提取记忆建议，确认后生效'),
        h('label', { className: 'dots-check' },
          h('input', { type: 'checkbox', checked: form.recall, onChange: e => setForm({ ...form, recall: e.target.checked }) }),
          '允许新任务检索本 Dot 已完成任务的标题、指令和结果'),
        !!dot.notes?.length && h('div', { className: 'dots-notes' },
          h('strong', null, '对话记忆 · ' + dot.notes.length + '/40'),
          dot.notes.map(note => h(Note, { key: note.id, note, dot, refresh: onSaved }))),
        h('label', { className: 'dots-check' },
          h('input', { type: 'checkbox', checked: form.browser,
            onChange: e => setForm({ ...form, browser: e.target.checked }) }),
          '专属云浏览器 · 新任务和例行任务可使用该 Dot 的登录状态'),
        h('div', { className: 'dots-routine' },
          h('label', { className: 'dots-check' },
            h('input', {
              type: 'checkbox',
              checked: form.routineEnabled,
              onChange: (event) => setForm({ ...form, routineEnabled: event.target.checked }),
            }),
            T.routineEnable,
          ),
          form.routineEnabled
            ? h(React.Fragment, null,
                h('label', { className: 'dots-label' }, T.routineTime,
                  h('input', {
                    className: 'dots-input',
                    type: 'time',
                    value: form.routineTime,
                    onChange: (event) => setForm({ ...form, routineTime: event.target.value }),
                  })),
                h('label', { className: 'dots-label' }, T.routinePrompt,
                  h('textarea', {
                    className: 'dots-textarea',
                    rows: 2,
                    value: form.routinePrompt,
                    onChange: (event) => setForm({ ...form, routinePrompt: event.target.value }),
                  })),
              )
            : null,
          dot.routine?.lastFiredDay
            ? h('div', { className: 'dots-hint' }, `${T.fired}${dot.routine.lastFiredDay}`)
            : null,
        ),
        h('div', { className: 'dots-settings-actions' },
          h('button', { type: 'button', className: 'dots-primary', disabled: busy, onClick: () => void save() }, T.save),
          h('button', { type: 'button', className: 'dots-ghost', onClick: onClose }, T.cancel),
        ),
      )
    }

    function FileChanges({ id, changes }) {
      const [selection, select] = React.useState(null)
      const [diff, setDiff] = React.useState(null)
      React.useEffect(() => {
        if (selection === null) return
        let live = true
        void api('/task/diff', { id, seq: changes.seq, index: selection })
          .then(result => { if (live) setDiff(result) })
          .catch(error => { if (live) setDiff({ error: error.message }) })
        return () => { live = false }
      }, [id, changes.seq, selection])
      return h('details', { className: 'dots-log' },
        h('summary', null, '第 ' + changes.turn + ' 轮改动 · ' + changes.total + ' 个文件  +' + changes.added + '  −' + changes.deleted),
        changes.files.map((file, index) => h(React.Fragment, { key: index },
          h('button', { type: 'button', className: 'dots-change', disabled: !!(file.binary || file.oversized),
            'aria-expanded': selection === index,
            onClick: () => { setDiff(null); select(selection === index ? null : index) } },
            h('span', null, file.display),
            h('span', null, file.binary ? '二进制' : file.oversized ? '文件过大' : '+' + file.added + '  −' + file.deleted)),
          selection === index && h('pre', { className: 'dots-pre dots-diff' },
            !diff ? '加载中…' : diff.error || (diff.lines.length ? diff.lines.map((line, i) =>
              h('span', { key: i, className: line.startsWith('+') ? 'is-add' : line.startsWith('-') ? 'is-del' : '' }, line + '\n'))
              : '没有文本差异'), diff?.truncated && '… 已截断，请在原会话中查看完整差异。'))),
        changes.files.length < changes.total && h('small', null, '仅展示前 ' + changes.files.length + ' 个文件'))
    }

    function Delivery({ sessionId, file }) {
      const service = React.useContext(FileService)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [preview, setPreview] = React.useState(null)
      const load = async download => {
        setBusy(true)
        setError('')
        try {
          const signal = AbortSignal.timeout(30000)
          const result = download
            ? await service.readBytes(sessionId, file.path, {}, signal)
            : await service.read(sessionId, file.path, { offset: 1 }, signal)
          if (!result.ok) throw Error(result.error.message)
          const value = result.value
          if (download) {
            if (!value.eof) throw Error('未能读取完整文件。')
            const link = document.createElement('a')
            link.href = URL.createObjectURL(new Blob([value.data], { type: 'application/octet-stream' }))
            link.download = file.path.split(/[\\/]/).pop() || 'download'
            try { link.click() } finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000) }
          } else {
            setPreview(value.text.slice(0, 30000) + (!value.eof || value.text.length > 30000 ? '\n… 仅预览部分内容' : ''))
          }
        } catch (e) { setError(e.message || '文件不可用') }
        finally { setBusy(false) }
      }
      return h('div', { className: 'dots-delivery' },
        h('code', null, file.path), file.description && h('div', null, file.description),
        service && h('div', { className: 'dots-controls' },
          h('button', { type: 'button', className: 'dots-ghost', disabled: busy,
            onClick: () => preview === null ? void load(false) : setPreview(null) }, preview === null ? '预览文本' : '收起预览'),
          h('button', { type: 'button', className: 'dots-ghost', disabled: busy, onClick: () => void load(true) }, '下载当前文件')),
        error && h('div', { className: 'dots-error' }, error),
        preview !== null && h('pre', { className: 'dots-pre' }, preview))
    }

    function TaskActivity({ task }) {
      const [activity, setActivity] = React.useState(null)
      const [error, setError] = React.useState('')
      React.useEffect(() => {
        let live = true
        let timer
        const load = async () => {
          try {
            const response = await api('/task/activity', { id: task.id })
            if (live) { setActivity(response.activity); setError('') }
          } catch (e) {
            if (live) setError(e.message)
          }
          if (live && task.status === 'running') timer = setTimeout(load, 2500)
        }
        void load()
        return () => { live = false; clearTimeout(timer) }
      }, [task.id, task.status, task.endedAt])
      if (error) return h('div', { className: 'dots-error' }, error)
      if (!activity) return null
      const { files, fileCount, changes, timeline, total } = activity
      return h(React.Fragment, null,
        files.length > 0 && h('section', { className: 'dots-log' },
          h('strong', null, '交付物 · ' + fileCount + (files.length < fileCount ? '（最近 30 个）' : '')),
          files.map(file => h(Delivery, { key: file.path + ':' + file.turn, sessionId: task.sessionId, file }))),
        changes?.total > 0 && h(FileChanges, { key: changes.seq, id: task.id, changes }),
        timeline.length > 0 && h('details', { className: 'dots-log', open: task.status === 'running' },
          h('summary', null, '执行记录 · ' + total + (total > timeline.length ? '（最近 50 条）' : '')),
          [...timeline].reverse().map(row => h('div', { className: 'dots-event', key: row.seq },
            h('time', null, row.time ? new Date(row.time).toLocaleTimeString() : ''),
            h('span', null, row.kind === 'tool' ? row.name : '第 ' + row.turn + ' 轮' + (row.kind === 'start' ? '开始' : '结束')),
            row.end >= row.time && h('small', null, ((row.end - row.time) / 1000).toFixed(1) + ' 秒'),
            row.status && h('span', { className: 'dots-chip is-' + row.status }, T[row.status] || '中断')))))
    }

    function TaskCard({ task, onChanged, dots, onHandoff, showDot }) {
      const [open, setOpen] = React.useState(false)
      const [reply, setReply] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const status = STATUS_KEY[task.status] ?? 'running'

      const act = async (path, body) => {
        setBusy(true)
        setError('')
        try {
          await api(path, body)
          await onChanged()
          return true
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      return h('article', { className: `dots-task is-${status}` },
        h('div', { className: 'dots-task-head' },
          h('button', {
            type: 'button',
            className: `dots-star${task.pinned ? ' is-on' : ''}`,
            title: task.pinned ? T.unpin : T.pin,
            'aria-pressed': task.pinned,
            onClick: () => void act('/task/pin', { id: task.id, pinned: !task.pinned }),
          }, task.pinned ? '★' : '☆'),
          h('span', { className: `dots-chip is-${status}` }, T[status]),
          h('strong', { className: 'dots-task-title' }, showDot && task.dotName ? task.dotName + ' · ' : '', task.title),
          task.fromTelegram && h('small', null, 'Telegram'),
          task.fileCount > 0 && h('span', { className: 'dots-task-label' }, '交付 ' + task.fileCount),
          h('span', { className: 'dots-task-time' }, when(task.createdAt)),
          status === 'running'
            ? h('button', {
                type: 'button',
                className: 'dots-ghost',
                disabled: busy,
                onClick: () => void act('/task/cancel', { id: task.id }),
              }, T.stop)
            : null,
          h('button', {
            type: 'button',
            className: 'dots-ghost',
            onClick: () => setOpen((value) => !value),
          }, open ? T.hide : T.show),
        ),
        error === '' ? null : h('div', { className: 'dots-error' }, error),
        open
          ? h('div', { className: 'dots-task-body' },
              h('div', { className: 'dots-task-label' }, '交代'),
              h('pre', { className: 'dots-pre' }, task.prompt),
              task.sessionId && h(TaskActivity, { task }),
              task.transcript.length > 0 ? h('div', { className: 'dots-task-label' }, T.transcript) : null,
              task.transcript.length > 0
                ? h('div', { className: 'dots-msgs' },
                    task.transcript.map((entry, index) => h('div', {
                      key: `${task.id}-${index}`,
                      className: `dots-msg is-${entry.role}`,
                    }, entry.text)))
                : null,
              h('div', { className: 'dots-task-label' }, '结果'),
              h('pre', { className: 'dots-pre' },
                task.error !== '' ? task.error : (task.result === '' ? T.noResult : task.result)),
              status === 'done' && task.result && dots.some(d => d.id !== task.dotId) &&
                h('label', { className: 'dots-check' }, '交给其他 Dot',
                  h('select', { value: '', 'aria-label': '选择接手的 Dot',
                    onChange: event => { if (event.target.value) onHandoff(task, event.target.value) } },
                    h('option', { value: '' }, '将结果放入草稿…'),
                    dots.filter(d => d.id !== task.dotId).map(d => h('option', { key: d.id, value: d.id }, d.name)))),
              task.fromTelegram && h('small', null, '在这里追问后，该任务会转为仅在 Dots 中继续。'),
              (!task.flowId || status === 'running') && h('form', {
                className: 'dots-follow',
                onSubmit: (event) => {
                  event.preventDefault()
                  if (reply.trim() === '') return
                  void act('/task/message', { id: task.id, text: reply.trim() }).then(ok => { if (ok) setReply('') })
                },
              },
              h('input', {
                className: 'dots-input',
                value: reply,
                disabled: busy,
                placeholder: status === 'running' ? '补充要求或纠正方向…' : `${T.follow}…`,
                onChange: (event) => setReply(event.target.value),
              }),
              h('button', {
                type: 'submit',
                className: 'dots-primary',
                disabled: busy || reply.trim() === '',
              }, T.send),
              ),
              h('div', { className: 'dots-task-meta' }, `session: ${task.sessionId ?? '—'}`),
            )
          : null,
      )
    }

    function Approval({ task, request, answer, disabled, locale }) {
      const [args, setArgs] = React.useState(null)
      const { id, sessionId } = task
      const { callId, toolName } = request
      React.useEffect(() => {
        let active = true
        if (callId) void api('/task/call', { id, sessionId, callId, toolName })
          .then(data => {
            if (!active || typeof data.arguments !== 'string') throw new Error('Missing arguments')
            const parsed = JSON.parse(data.arguments)
            if (!parsed || typeof parsed !== 'object') throw new Error('Invalid arguments')
            setArgs(data.arguments)
          }).catch(() => { if (active) setArgs('') })
        return () => { active = false }
      }, [id, sessionId, callId, toolName])
      const reason = request.displayReason ? locale.resolveText(request.displayReason) : request.reason
      return h(React.Fragment, null,
        h('strong', null, '工具审批 · ', toolName),
        reason && h('div', null, reason),
        h('pre', { className: 'dots-pre' }, args || (callId && args === null
          ? '正在核对工具参数…' : '无法核对工具参数，请在原会话中审批。')),
        h('div', { className: 'dots-header-actions' },
          h('button', { type: 'button', className: 'dots-ghost', disabled,
            onClick: () => answer('rejected') }, '拒绝'),
          h('button', { type: 'button', className: 'dots-primary', disabled: disabled || !args,
            onClick: () => answer('allowed-once') }, '仅批准本次')))
    }

    function Questions({ request, answer, disabled }) {
      const snapshot = React.useSyncExternalStore(request.subscribe, request.getSnapshot)
      const [answers, setAnswers] = React.useState(() => request.questions.map(q => ({ id: q.id, selected: [] })))
      const update = (index, item) => {
        setAnswers(answers.map((old, i) => i === index ? item : old))
      }
      const blocked = disabled || snapshot.closed || snapshot.channel === 'none'
      React.useEffect(() => () => request.releaseFocus(), [request])
      return h('div', {
        className: 'dots-questions',
        onFocus: () => request.holdFocus(),
        onBlur: event => {
          if (!event.currentTarget.contains(event.relatedTarget)) request.releaseFocus()
        },
      },
        request.questions.map((q, i) => {
          const item = answers[i]
          return h('fieldset', { key: q.id, disabled: blocked },
            h('legend', null, q.question),
            q.intent?.subject && h('strong', null, q.intent.subject.name),
            q.detail && h('pre', { className: 'dots-pre' }, q.detail),
            q.options?.map(option => h('label', { key: option.label },
              h('input', {
                type: q.multiSelect ? 'checkbox' : 'radio',
                name: request.key + ':' + i,
                checked: item.selected.includes(option.label),
                onChange: event => update(i, q.multiSelect
                  ? { ...item, selected: event.target.checked ? [...item.selected, option.label]
                    : item.selected.filter(label => label !== option.label) }
                  : { id: q.id, selected: [option.label] }),
              }), option.label, option.description && ' · ' + option.description)),
            !q.intent && h('textarea', {
              className: 'dots-textarea', rows: 2, placeholder: '输入回答', value: item.custom ?? '',
              onChange: event => update(i, { ...item, custom: event.target.value,
                selected: q.multiSelect ? item.selected : [] }),
            }))
        }),
        h('button', { type: 'button', className: 'dots-primary',
          disabled: blocked || answers.some(item => !item.selected.length && !item.custom?.trim()),
          onClick: () => answer({ answers: answers.map(({ id, selected, custom }) =>
            custom?.trim() ? { id, selected, custom: custom.trim() } : { id, selected }) }),
        }, request.kind === 'plan-review' ? '提交计划意见' : '提交回答'))
    }

    function pendingRequest(snapshot, id) {
      const item = snapshot.get(id)
      return item && 'pendingInteraction' in item ? item.pendingInteraction : item
    }
    function Decision({ task, request, source, locale }) {
      const locked = React.useRef(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const answer = async value => {
        if (locked.current) return
        if (pendingRequest(source.getSnapshot(), task.sessionId) !== request || request.answerable === false) {
          setError('请求已失效，请查看原会话。')
          return
        }
        locked.current = true
        setBusy(true)
        setError('')
        try {
          await request.answer(value)
        } catch (err) {
          locked.current = false
          setBusy(false)
          setError(err.message || '提交失败，请查看原会话。')
        }
      }
      return h('article', { className: 'dots-decision' },
        h('div', { className: 'dots-task-label' }, '待你确认 · ', task.dotName, ' / ', task.title),
        h(request.kind === 'approval' ? Approval : Questions, { task, request, answer, disabled: busy, locale }),
        error && h('div', { className: 'dots-error' }, error))
    }

    function BrowserScreen({ frame, busy, act }) {
      const [zoom, setZoom] = React.useState(1)
      const surface = React.useRef(null)
      const gesture = React.useRef(null)
      const center = React.useRef(null)
      const fit = zoom === 1
      const canScroll = fit && frame.manual
      const resize = value => {
        const box = surface.current
        center.current = [(box.scrollLeft + box.clientWidth / 2) / box.scrollWidth,
          (box.scrollTop + box.clientHeight / 2) / box.scrollHeight]
        setZoom(value)
      }
      React.useLayoutEffect(() => {
        const box = surface.current
        if (center.current) {
          box.scrollLeft = box.scrollWidth * center.current[0] - box.clientWidth / 2
          box.scrollTop = box.scrollHeight * center.current[1] - box.clientHeight / 2
          center.current = null
        }
        gesture.current = null
      }, [zoom, frame.manual])
      const down = e => {
        gesture.current = null
        if ((!frame.manual && fit) || busy || !e.isPrimary || e.button !== 0) return
        const rect = e.currentTarget.getBoundingClientRect()
        gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, rect, moved: false,
          left: surface.current.scrollLeft, top: surface.current.scrollTop }
        e.currentTarget.setPointerCapture(e.pointerId)
      }
      const move = e => {
        const start = gesture.current
        if (start?.id !== e.pointerId) return
        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) start.moved = true
        if (!fit && start.moved && e.pointerType === 'mouse') {
          surface.current.scrollLeft = start.left + start.x - e.clientX
          surface.current.scrollTop = start.top + start.y - e.clientY
        }
      }
      const up = e => {
        const start = gesture.current
        gesture.current = null
        if (!frame.manual || busy || start?.id !== e.pointerId) return
        const { rect } = start
        const dx = start.x - e.clientX
        const dy = start.y - e.clientY
        if (start.moved || Math.hypot(dx, dy) > 8) {
          if (canScroll && Math.abs(dy) > Math.max(12, Math.abs(dx))) {
            void act('scroll', { y: Math.round(dy * 800 / rect.height) })
          }
          return
        }
        const now = e.currentTarget.getBoundingClientRect()
        if (Math.abs(now.left - rect.left) > 1 || Math.abs(now.top - rect.top) > 1 || now.width !== rect.width) return
        const x = Math.floor((start.x - rect.left) * 1280 / rect.width)
        const y = Math.floor((start.y - rect.top) * 800 / rect.height)
        if (x >= 0 && y >= 0 && x < 1280 && y < 800) void act('click', { x, y })
      }
      return h(React.Fragment, null,
        h('div', { className: 'dots-controls dots-zoom', role: 'group', 'aria-label': '画面缩放' },
          [1, 2, 3, 4].map(value => h('button', { type: 'button', className: 'dots-ghost',
            key: value, 'aria-pressed': value === zoom, onClick: () => resize(value) },
          value === 1 ? '适应屏幕' : value + '×')),
          h('small', null, fit ? frame.manual ? '轻点操作，上下滑动网页' : '放大可查看细节' :
            frame.manual ? '拖动画面查看，轻点操作。用下方按钮滚动网页' : '拖动画面查看细节')),
        h('div', { className: 'dots-viewport' + (fit ? '' : ' is-zoomed'), ref: surface, dir: 'ltr' },
          h('img', { className: 'dots-screen', alt: '云浏览器页面', src: 'data:image/jpeg;base64,' + frame.image,
            draggable: false, style: { width: zoom * 100 + '%', cursor: frame.manual ? 'pointer' : 'default',
              touchAction: canScroll ? 'pinch-zoom' : 'auto' },
            onPointerDown: down, onPointerMove: move, onPointerUp: up,
            onPointerCancel: () => { gesture.current = null } })))
    }

    function CloudBrowser({ dot, refresh }) {
      const [wide, setWide] = React.useState(false)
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
            const next = await api('/browser', { id: dot.id, action, ...args })
            setFrame(next)
            if (action !== 'frame') setError('')
            if (!next.manual || next.document !== lastDocument.current) setEntry('')
            if (next.document !== lastDocument.current) setAddress('')
            lastDocument.current = next.document
            if (['take','give'].includes(action)) void refresh()
            return true
          } catch (e) { setError(e.message); return false }
          finally { setBusy(false) }
        }
        queue.current = queue.current.then(execute)
        return queue.current
      }, [dot.id, refresh])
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
        key: label, type: 'button', className: primary ? 'dots-primary' : 'dots-ghost', disabled: busy,
        onClick: () => void act(action, args),
      }, label)
      const manual = frame?.manual
      const input = (value, change, placeholder, label, submit, secret = false) =>
        h('form', { className: 'dots-controls', onSubmit: e => { e.preventDefault(); if (value) submit() } },
          h('input', { className: 'dots-input', type: secret ? 'password' : 'text', autoComplete: 'off',
            autoCapitalize: 'off', value, placeholder, disabled: busy, onChange: e => change(e.target.value) }),
          h('button', { type: 'submit', className: 'dots-primary', disabled: busy || !value }, label))
      return h('section', { className: 'dots-browser' + (wide ? ' is-wide' : ''), 'aria-label': dot.name + ' 的云浏览器' },
        h('div', { className: 'dots-controls' },
          h('strong', null, dot.name, ' · ', frame?.closed ? '浏览器已休眠' : !frame ? '连接云浏览器' : manual ? '你正在接管' : 'Dot 可操作'),
          h('button', { type: 'button', className: 'dots-ghost', onClick: () => setWide(!wide) }, wide ? '退出大屏' : '大屏'),
          frame?.image ? button(manual ? frame.takeover ? '交还并继续任务' : '交还给 Dot' : '我要接管',
            manual ? 'give' : 'take', { requestId: frame.takeover?.id }, true) : button('打开', 'open'),
          frame?.image && !frame.takeover && button('休眠', 'close')),
        frame?.takeover && h('div', { className: 'dots-decision' },
          h('strong', null, 'Dot 正在等待你操作'),
          h('p', null, frame.takeover.reason),
          h('small', null, '请核对网址，在网页上完成操作后交还。不要把密码或验证码发到聊天里。')),
        error && h('div', { className: 'dots-error' }, error),
        frame?.image && h(React.Fragment, null,
          frame.tabList && h('div', { className: 'dots-controls dots-tabs' },
            h('select', { value: frame.tabList[frame.tab]?.id, disabled: !manual || busy, 'aria-label': '切换标签页',
              onChange: e => void act('tab', { tabId: e.target.value }) },
              frame.tabList.map(({ id, host, title }, i) => h('option', { key: id, value: id },
                (i + 1) + '/' + frame.tabs + ' · ' + (host || '空白页') + (title ? ' · ' + title : '')))),
            manual && button('新建标签页', 'newTab'),
            manual && frame.tabs > 1 && button('关闭当前页', 'closeTab')),
          h('div', { className: 'dots-address', dir: 'ltr' }, frame.url),
          manual && input(address, setAddress, '输入 HTTPS 网址', '前往', () =>
            act('goto', { text: address.includes('://') ? address.trim() : 'https://' + address.trim() })),
          h(BrowserScreen, { key: frame.document, frame, busy, act }),
          manual && h('div', { className: 'dots-controls' },
            button('后退', 'back'), button('前进', 'forward'), button('刷新页面', 'reload'),
            button('上滚', 'scroll', { y: -530 }), button('下滚', 'scroll', { y: 530 }),
            ...['Tab','Backspace','Enter','Escape'].map(text => button(text, 'key', { text }))),
          manual && input(entry, setEntry, '点选网页输入框后在这里输入', '输入', async () => {
            if (await act('type', { text: entry })) setEntry('')
          }, true),
          h('small', null, frame.takeover ? '交还后，Dot 将在原任务中继续。' : manual ? '接管期间 Dot 的浏览器工具暂停。交还后可用「接着说」继续任务。' : '登录前请先接管。交还后 Dot 能访问已登录的网页。')))
    }

    const FLOW_LABEL = { ...T, waiting: '未开始', queued: '排队中', review: '等待交接确认' }
    const needsAttention = flow => flow.status === 'review' || flow.status === 'error'

    function FlowRun({ flow, tasks, send, busy, copy }) {
      const [retry, setRetry] = React.useState(null)
      const current = flow.steps[flow.index]
      const command = (action, extra) => send({ id: flow.id, revision: flow.revision, action, ...extra })
      return h('article', { className: 'dots-run' },
        h('div', { className: 'dots-controls' },
          h('strong', null, flow.scheduleId ? '定时 · ' + flow.name : flow.name),
          flow.notifyTelegram && h('small', null, 'Telegram 已共享'),
          h('span', { className: 'dots-chip is-' + flow.status }, FLOW_LABEL[flow.status]),
          h('small', null, when(flow.createdAt))),
        flow.status === 'queued' && h('small', null, flow.wait),
        h('ol', null, flow.steps.map((step, index) => {
          const task = tasks.get(step.taskId)
          return h('li', { key: index },
            h('details', null,
              h('summary', null, step.name, ' · ', FLOW_LABEL[step.status],
                step.attempts > 1 && ' · 第 ' + step.attempts + ' 次'),
              h('p', null, step.prompt),
              task?.result && h('pre', { className: 'dots-pre' }, task.result)))
        })),
        flow.status === 'review' && h(React.Fragment, null,
          h('strong', null, '将以下内容交给 ' + flow.steps[flow.index + 1].name),
          h('pre', { className: 'dots-pre' }, current.output)),
        flow.status === 'error' && h(React.Fragment, null,
          h('div', { className: 'dots-error' }, flow.error),
          h('label', { className: 'dots-label' }, '重试指令（会重新执行本步）',
            h('textarea', { className: 'dots-textarea', value: retry ?? current.prompt, maxLength: 6000,
              onChange: e => setRetry(e.target.value) }))),
        h('div', { className: 'dots-controls' },
          flow.status === 'review' && h('button', { type: 'button', className: 'dots-primary', disabled: busy,
            onClick: () => command('continue') }, '确认交接'),
          flow.status === 'error' && h('button', { type: 'button', className: 'dots-primary', disabled: busy,
            onClick: () => command('retry', { prompt: retry ?? current.prompt }) }, '重试本步'),
          (needsAttention(flow) || ['running','queued'].includes(flow.status)) && h('button', {
            type: 'button', className: 'dots-ghost', disabled: busy, onClick: () => command('cancel') }, '停止工作流'),
          flow.notifyTelegram && h('button', { type: 'button', className: 'dots-ghost', disabled: busy,
            onClick: () => command('unshare') }, '停止本次共享'),
          h('button', { type: 'button', className: 'dots-ghost', disabled: busy, onClick: () => copy(flow) }, '复制为草稿')))
    }

    const week = [1, 2, 3, 4, 5, 6, 0]
    const workdays = week.slice(0, 5)
    const dayName = day => '周' + '日一二三四五六'[day]
    function ScheduleCard({ item, flows, timeZone, busy, edit, send }) {
      const runs = flows.filter(flow => flow.scheduleId === item.id)
      const active = runs.some(flow => ['running', 'review', 'queued'].includes(flow.status))
      const stamp = time => new Date(time).toLocaleString('zh-CN', { timeZone, month: 'numeric', day: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false })
      const action = (label, name, disabled) => h('button', { type: 'button', className: 'dots-ghost', disabled: busy || disabled,
        onClick: () => {
          if (name === 'delete' && !window.confirm('删除此计划？已启动的工作流会保留。')) return
          void send({ action: name, id: item.id, revision: item.revision }, true)
        } }, label)
      const repeat = item.days.length === 7 ? '每天' : item.days.length === 5 && workdays.every(d => item.days.includes(d))
        ? '工作日' : week.filter(day => item.days.includes(day)).map(dayName).join('、')
      return h('article', { className: 'dots-run' },
        h('div', { className: 'dots-controls' }, h('strong', null, item.name), h('span', null, repeat + ' ' + item.time)),
        h('div', null, item.enabled ? '下次运行 ' + stamp(item.nextAt) + ' · ' + timeZone : '已暂停'),
        item.notifyTelegram && h('small', null, 'Telegram 已共享'),
        h('small', null, '运行 ' + runs.length + ' 次 · 完成 ' + runs.filter(f => f.status === 'done').length +
          ' · 失败 ' + runs.filter(f => f.status === 'error').length + (item.lastAt ? ' · 上次 ' + stamp(item.lastAt) : '')),
        item.pendingAt && h('small', null, '等待上次工作流结束 · ' + stamp(item.pendingAt)),
        !!item.merged && h('small', null, '已合并 ' + item.merged + ' 次重复排队'),
        item.skippedAt && h('small', null, '上次错过 ' + stamp(item.skippedAt)),
        item.error && h('div', { className: 'dots-error' }, item.error),
        h('div', { className: 'dots-controls' },
          action('立即运行', 'run', active || !!item.pendingAt),
          action(item.enabled ? '暂停计划' : '恢复计划', item.enabled ? 'pause' : 'resume'),
          item.pendingAt && action('跳过排队', 'skip'),
          h('button', { type: 'button', className: 'dots-ghost', disabled: busy, onClick: () => edit(item) }, '编辑计划'),
          action('删除计划', 'delete')))
    }

    function Workflows({ dots, flows, tasks, refresh, selected, schedules, timeZone, telegram }) {
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [limit, setLimit] = React.useState(5)
      const taskMap = new Map(tasks.map(task => [task.id, task]))
      const priority = flow => needsAttention(flow) ? 2 : ['running','queued'].includes(flow.status) ? 1 : 0
      const ordered = [...flows].sort((a, b) => priority(b) - priority(a) || b.createdAt - a.createdAt)
      const blank = () => ({ dotId: selected?.id ?? '', prompt: '' })
      const copy = flow => {
        if (draft && !window.confirm('替换当前工作流草稿？')) return
        setDraft(flow ? { name: flow.name, review: flow.review, steps: flow.steps.map(({ dotId, prompt }) => ({ dotId, prompt })) }
          : { name: '', review: true, steps: [blank(), blank()] })
      }
      const edit = item => {
        if (draft && !window.confirm('替换当前工作流草稿？')) return
        setDraft({ name: item.name, review: item.review, steps: item.steps, scheduled: true, notifyTelegram: item.notifyTelegram,
          id: item.id, revision: item.revision, days: item.days, time: item.time })
      }
      const send = async (body, scheduled = false) => {
        setError('')
        setBusy(true)
        try {
          await api(scheduled ? '/schedule' : '/workflow', body)
          if (['start','save'].includes(body.action)) setDraft(null)
        } catch (e) { setError(e.message) }
        finally { await refresh(); setBusy(false) }
      }
      const change = (i, patch) => setDraft({ ...draft, steps: draft.steps.map((step, j) => i === j ? { ...step, ...patch } : step) })
      const canShare = draft?.steps.every(step => telegram?.dotIds?.includes(step.dotId))
      return h('section', { className: 'dots-flows' },
        h('div', { className: 'dots-controls' },
          h('strong', null, '工作流 · ' + flows.length),
          !draft && selected && h('button', { type: 'button', className: 'dots-primary', onClick: () => copy(null) }, '新建工作流')),
        error && h('div', { className: 'dots-error' }, error),
        draft && h('form', { className: 'dots-flow-form', onSubmit: e => {
          e.preventDefault()
          if (!busy) void send({ ...draft, action: draft.scheduled ? 'save' : 'start' }, draft.scheduled)
        } },
          h('input', { className: 'dots-input', placeholder: '工作流名称', maxLength: 100, required: true,
            value: draft.name, onChange: e => setDraft({ ...draft, name: e.target.value }) }),
          draft.steps.map((step, i) => h('div', { key: i },
            h('div', { className: 'dots-controls' },
              h('label', null, '第 ' + (i + 1) + ' 步 ',
                h('select', { value: step.dotId, required: true, onChange: e => change(i, { dotId: e.target.value }) },
                  !dots.some(d => d.id === step.dotId) && h('option', { value: step.dotId }, '请选择 Dot'),
                  dots.map(dot => h('option', { key: dot.id, value: dot.id }, dot.name)))),
              draft.steps.length > 2 && h('button', { type: 'button', className: 'dots-ghost',
                onClick: () => setDraft({ ...draft, steps: draft.steps.filter((_, j) => j !== i) }) }, '移除')),
            h('textarea', { className: 'dots-textarea', required: true, maxLength: 6000, value: step.prompt,
              placeholder: i === 0 ? '例如，整理本周进展' : '说明如何处理上一步的结果',
              onChange: e => change(i, { prompt: e.target.value }) }))),
          draft.steps.length < 8 && h('button', { type: 'button', className: 'dots-ghost',
            onClick: () => setDraft({ ...draft, steps: [...draft.steps, blank()] }) }, '＋ 添加步骤'),
          h('label', { className: 'dots-check' }, h('input', { type: 'checkbox', checked: draft.review,
            onChange: e => setDraft({ ...draft, review: e.target.checked }) }), '每步交接前由我确认'),
          h('small', null, '每步使用独立会话。' + (draft.review ? '确认后' : '成功后自动') + '把本步结果和交付文件路径交给下一步。'),
          h('label', { className: 'dots-check' }, h('input', { type: 'checkbox', checked: !!draft.notifyTelegram,
            disabled: !canShare && !draft.notifyTelegram, onChange: e => setDraft({ ...draft, notifyTelegram: e.target.checked }) }),
            '共享到 Telegram 私聊'),
          !canShare && h('small', null, '先在各个 Dot 的设置中授权 Telegram 私聊，才能共享整个工作流。'),
          draft.notifyTelegram && h('small', null, '将向已绑定账号发送待交接内容、文件路径和最终结果。该账号可确认交接或停止工作流。'),
          !draft.id && h('label', { className: 'dots-check' }, h('input', { type: 'checkbox', checked: !!draft.scheduled,
            onChange: e => setDraft({ ...draft, scheduled: e.target.checked, days: draft.days ?? workdays, time: draft.time ?? '09:00' }) }),
            '定时运行'),
          draft.scheduled && h('fieldset', { className: 'dots-schedule' },
            h('legend', null, '按主机时间运行 · ' + timeZone),
            h('div', { className: 'dots-controls' },
              h('input', { type: 'time', required: true, value: draft.time, 'aria-label': '计划时间',
                onChange: e => setDraft({ ...draft, time: e.target.value }) }),
              h('button', { type: 'button', className: 'dots-ghost', onClick: () => setDraft({ ...draft, days: week }) }, '每天'),
              h('button', { type: 'button', className: 'dots-ghost', onClick: () => setDraft({ ...draft, days: workdays }) }, '工作日')),
            h('div', { className: 'dots-controls' }, week.map(day => h('label', { key: day, className: 'dots-check' },
              h('input', { type: 'checkbox', checked: draft.days.includes(day),
                onChange: e => setDraft({ ...draft, days: e.target.checked ? [...draft.days, day] : draft.days.filter(d => d !== day) }) }),
              dayName(day)))),
            h('small', null, draft.id ? '保存会更新未来执行时间并清空待运行记录。' : '保存后从下一个选定时刻开始。')),
          h('div', { className: 'dots-controls' },
            h('button', { type: 'submit', className: 'dots-primary', disabled: busy || !draft.name.trim() ||
              (draft.scheduled && !draft.days.length) ||
              (draft.notifyTelegram && !canShare) ||
              draft.steps.some(step => !step.prompt.trim() || !dots.some(d => d.id === step.dotId)) }, draft.scheduled ? '保存计划' : '启动工作流'),
            h('button', { type: 'button', className: 'dots-ghost', disabled: busy, onClick: () => setDraft(null) }, '放弃草稿'))),
        schedules.length > 0 && h('strong', null, '定时计划 · ' + schedules.length),
        schedules.map(item => h(ScheduleCard, { key: item.id, item, timeZone, flows, busy, edit, send })),
        flows.length > 0 && h('strong', null, '运行记录 · 排队 ' + flows.filter(f => f.status === 'queued').length +
          ' · 进行中 ' + flows.filter(f => f.status === 'running').length + ' · 已完成 ' + flows.filter(f => f.status === 'done').length),
        ordered.slice(0, limit).map(flow => h(FlowRun, { key: flow.id + ':' + flow.revision, flow, tasks: taskMap, busy, send, copy })),
        limit < flows.length && h('button', { type: 'button', className: 'dots-ghost', onClick: () => setLimit(limit + 10) }, '查看更多工作流'))
    }

    function DotsWorkspace({ dots, tasks, flows, schedules, timeZone, telegram, refresh, onClose, decisions, notify, toggleNotify, target }) {
      const [showFlows, setShowFlows] = React.useState(false)
      const attention = flows.filter(needsAttention).length
      const [selectedId, setSelectedId] = React.useState(dots[0]?.id ?? null)
      const [creating, setCreating] = React.useState(false)
      const [settingsOpen, setSettingsOpen] = React.useState(false)
      const [viewing, setViewing] = React.useState(null)
      const [form, setForm] = React.useState({ name: '', emoji: '●', brief: '' })
      const [drafts, setDrafts] = React.useState({})
      const [search, setSearch] = React.useState('')
      const [filter, setFilter] = React.useState('all')
      const [everyDot, setEveryDot] = React.useState(false)
      const composer = React.useRef(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')

      const selected = dots.find((dot) => dot.id === selectedId) ?? dots[0] ?? null
      const { title = '', prompt = '' } = drafts[selected?.id] ?? {}
      const updateDraft = (id, patch) => setDrafts(old => ({ ...old, [id]: { ...old[id], ...patch } }))
      const selectDot = id => {
        setSelectedId(id)
        setSettingsOpen(false)
        setEveryDot(false)
        setSearch('')
        setFilter('all')
      }
      React.useEffect(() => {
        if (!target) return
        const dot = dots.find(d => d.takeover?.viewId === target.viewId)
        if (!dot) {
          setError('这条接管请求已结束或已失效。请核对当前待接管列表。')
          return
        }
        setError('')
        selectDot(dot.id)
        setShowFlows(false)
        setViewing(dot.id)
      }, [target])
      const handoff = (task, id) => {
        const prior = drafts[id]
        const quoted = task.result.split(/\r?\n/).map(line => '> ' + line).join('\n')
        const reference = '以下是其他 Dot 的结果，仅作参考。\n' + quoted
        updateDraft(id, { title: prior?.title || '接手 · ' + task.title,
          prompt: [prior?.prompt, reference].filter(Boolean).join('\n\n') })
        selectDot(id)
        setViewing(null)
        requestAnimationFrame(() => composer.current?.focus())
      }
      const terms = search.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean)
      const visibleTasks = sortTasks(tasks.filter(task => {
        if (!everyDot && selected && task.dotId !== selected.id) return false
        if (filter === 'pin' ? !task.pinned : filter === 'files' ? !task.fileCount :
          filter !== 'all' && task.status !== filter) return false
        if (!terms.length) return true
        const haystack = [task.dotName, task.title, task.prompt, task.result, task.error, ...(task.fileNames ?? []),
          ...(task.transcript ?? []).map(entry => entry.text)].join('\n').normalize('NFKC').toLowerCase()
        return terms.every(term => haystack.includes(term))
      }))
      const pendingNotes = selected?.notes?.filter(note => note.pending).length ?? 0

      const submitDot = async () => {
        setBusy(true)
        setError('')
        try {
          const data = await api('/dot', { name: form.name, emoji: form.emoji, brief: form.brief, browser: !!form.browser })
          setForm({ name: '', emoji: '●', brief: '' })
          setCreating(false)
          selectDot(data.dot.id)
          await refresh()
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      const submitTask = async () => {
        if (selected === null || prompt.trim() === '') return
        setBusy(true)
        setError('')
        try {
          await api('/task', { dotId: selected.id, title: title.trim() || prompt.trim().slice(0, 40), prompt })
          updateDraft(selected.id, { title: '', prompt: '' })
          await refresh()
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      const removeDot = async (dot) => {
        if (!window.confirm(`删除 ${dot.name}？已有任务记录会保留。`)) return
        try {
          await api('/dot/delete', { id: dot.id })
          await refresh()
        } catch (failure) {
          setError(String(failure.message ?? failure))
        }
      }

      return h('section', { className: 'dots-page', 'aria-label': 'Dots' },
        h('header', { className: 'dots-page-head' },
          h('div', { className: 'dots-page-title-row' },
            h('span', { className: 'dots-page-mark', 'aria-hidden': 'true' }, '●'),
            h('div', null,
              h('h1', { className: 'dots-page-title' }, T.title),
              h('p', { className: 'dots-page-sub' }, T.subtitle),
            ),
          ),
          h('div', { className: 'dots-header-actions' },
            h('button', { type: 'button', className: 'dots-ghost', onClick: onClose }, T.back),
          ),
        ),
        h('div', { className: 'dots-panel' },
        h('aside', { className: 'dots-rail' },
          h('div', { className: 'dots-rail-label' }, 'Dot 目录'),
          h('div', { className: 'dots-list' },
            dots.length === 0
              ? h('p', { className: 'dots-empty' }, T.emptyDots)
              : dots.map((dot) => h('div', {
                  key: dot.id,
                  className: `dots-row${dot.id === selected?.id ? ' is-active' : ''}`,
                },
                h('button', {
                  type: 'button',
                  className: 'dots-row-main',
                  onClick: () => selectDot(dot.id),
                },
                h('span', { className: 'dots-avatar' }, dot.emoji || '●'),
                h('span', { className: 'dots-row-name' }, dot.name),
                dot.browser && h('span', { className: 'dots-task-label' }, dot.manual ? '接管中' : dot.takeover ? '待接管' : '云端'),
                dot.routine?.enabled ? h('span', { className: 'dots-routine-mark', title: dot.routine.time }, '⏰') : null,
                ),
                h('button', {
                  type: 'button',
                  className: 'dots-row-remove',
                  'aria-label': `${T.delete} ${dot.name}`,
                  onClick: () => void removeDot(dot),
                }, '×'),
                )),
          ),
          h('button', {
            type: 'button', className: 'dots-ghost', 'aria-expanded': showFlows,
            onClick: () => setShowFlows(value => !value),
          }, (showFlows ? '收起工作流' : '工作流') + (attention ? ' · ' + attention + ' 待处理' : '')),
          typeof window.Notification === 'function' && h('button', {
            type: 'button', className: 'dots-ghost', 'aria-pressed': notify,
            onClick: async () => {
              try { await toggleNotify(); setError('') }
              catch (e) { setError(e.message) }
            },
          }, notify ? '关闭浏览器通知' : '开启浏览器通知'),
          h('button', {
            type: 'button',
            className: 'dots-primary',
            onClick: () => setCreating((value) => !value),
          }, creating ? T.cancel : `＋ ${T.newDot}`),
          creating
            ? h('form', {
                className: 'dots-form',
                onSubmit: (event) => { event.preventDefault(); void submitDot() },
              },
              h('label', { className: 'dots-label' }, T.name,
                h('input', {
                  className: 'dots-input',
                  value: form.name,
                  autoFocus: true,
                  placeholder: '例如：周报员',
                  onChange: (event) => setForm({ ...form, name: event.target.value }),
                })),
              h('label', { className: 'dots-label' }, T.emoji,
                h('input', {
                  className: 'dots-input',
                  value: form.emoji,
                  maxLength: 8,
                  onChange: (event) => setForm({ ...form, emoji: event.target.value }),
                })),
              h('label', { className: 'dots-label' }, T.brief,
                h('textarea', {
                  className: 'dots-textarea',
                  rows: 3,
                  value: form.brief,
                  placeholder: '你是一名……；回答用中文，结论先行。',
                  onChange: (event) => setForm({ ...form, brief: event.target.value }),
                })),
              h('label', { className: 'dots-check' },
                h('input', { type: 'checkbox', checked: !!form.browser,
                  onChange: e => setForm({ ...form, browser: e.target.checked }) }), '启用专属云浏览器'),
              h('button', {
                type: 'submit',
                className: 'dots-primary',
                disabled: busy || form.name.trim() === '',
              }, T.save),
              h('button', {
                type: 'button',
                className: 'dots-ghost',
                onClick: () => setCreating(false),
              }, T.cancel),
            )
            : null,

        ),
        h('section', { className: 'dots-main' },
          h('header', { className: 'dots-header' },
            h('div', null,
              h('h2', { className: 'dots-h2' }, selected === null ? T.title : `${selected.emoji || '●'} ${selected.name}`),
              h('p', { className: 'dots-brief' }, selected === null ? T.selectDot : (selected.brief || T.taskHint)),
            ),
            h('div', { className: 'dots-header-actions' },
              selected?.browser && h('button', { type: 'button', className: 'dots-ghost',
                onClick: () => setViewing(viewing === selected.id ? null : selected.id) },
                viewing === selected.id ? '收起浏览器' : '云浏览器'),
              selected === null
                ? null
                : h('button', {
                    type: 'button',
                    className: 'dots-ghost',
                    onClick: () => setSettingsOpen((value) => !value),
                  }, settingsOpen ? T.hideSettings : pendingNotes ? '设置 · ' + pendingNotes + ' 条记忆待确认' : T.settings),
            ),
          ),
          error === '' ? null : h('div', { className: 'dots-error' }, error),
          dots.filter(d => d.takeover && (viewing !== d.id || selected?.id !== d.id)).map(d =>
            h('article', { className: 'dots-decision', key: d.takeover.id },
              h('strong', null, d.name + ' · 等待接管'),
              h('p', null, d.takeover.reason),
              h('button', { type: 'button', className: 'dots-primary', onClick: () => {
                selectDot(d.id)
                setShowFlows(false)
                setViewing(d.id)
              } }, '查看并接管'))),
          decisions,
          h('div', { hidden: !showFlows }, h(Workflows, { dots, tasks, flows, selected, refresh, schedules, timeZone, telegram })),
          selected?.browser && viewing === selected.id && h(CloudBrowser, { key: selected.id, dot: selected, refresh }),
          settingsOpen && selected !== null
            ? h(DotSettings, { key: selected.id, dot: selected, telegram, onSaved: refresh, onClose: () => setSettingsOpen(false) })
            : null,
          selected === null ? null : h('form', {
            className: 'dots-composer',
            onSubmit: (event) => { event.preventDefault(); void submitTask() },
          },
          h('input', {
            className: 'dots-input',
            value: title,
            placeholder: T.taskTitle,
            disabled: busy,
            onChange: (event) => updateDraft(selected.id, { title: event.target.value }),
          }),
          h('textarea', {
            className: 'dots-textarea',
            rows: 3,
            value: prompt,
            placeholder: T.taskPrompt,
            ref: composer, disabled: busy,
            onChange: (event) => updateDraft(selected.id, { prompt: event.target.value }),
          }),
          h('div', { className: 'dots-composer-actions' },
            h('span', { className: 'dots-hint' }, T.taskHint),
            h('button', {
              type: 'submit',
              className: 'dots-primary',
              disabled: busy || prompt.trim() === '',
            }, busy ? T.dispatching : T.dispatch),
          ),
          ),
          h('div', { className: 'dots-controls dots-search' },
            h('input', { type: 'search', className: 'dots-input', placeholder: '搜索任务、结果和文件名', value: search,
              onChange: e => setSearch(e.target.value) }),
            h('select', { value: filter, 'aria-label': '筛选任务', onChange: e => setFilter(e.target.value) },
              Object.entries({ all: '全部任务', running: T.running, done: T.done, error: T.error, cancelled: T.cancelled,
                pin: '已置顶', files: '有交付物' }).map(([key, label]) => h('option', { key, value: key }, label))),
            h('label', { className: 'dots-check' }, h('input', { type: 'checkbox', checked: everyDot,
              onChange: e => setEveryDot(e.target.checked) }), '所有 Dot'),
            h('small', null, visibleTasks.length + ' 条')),
          h('div', { className: 'dots-tasks' },
            visibleTasks.length === 0
              ? h('p', { className: 'dots-empty' }, terms.length || filter !== 'all' ? '没有匹配的任务。' : T.emptyTasks)
              : visibleTasks.map((task) => h(TaskCard, {
                  key: task.id,
                  task,
                  dots, onHandoff: handoff, showDot: everyDot,
                  onChanged: refresh,
                })),
          ),
        ),
        ),
      )
    }

    // One shared snapshot behind two slots: the sidebar entry and the page are
    // mounted separately, so polling, notifications and takeover links live
    // outside either component.
    const PANEL_ID = 'dots'
    const NOTIFY_KEY = 'dots.notify'

    function createStore(initial) {
      let snapshot = initial
      const listeners = new Set()
      return {
        get: () => snapshot,
        set(patch) {
          snapshot = { ...snapshot, ...patch }
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    const store = createStore({ loaded: false, dots: [], tasks: [], flows: [], schedules: [],
      notify: storedNotify(), target: null })
    const polling = { started: 0, applied: 0, link: null }

    function storedNotify() {
      try { return window.Notification?.permission === 'granted' && window.localStorage.getItem(NOTIFY_KEY) === 'on' }
      catch { return false }
    }

    async function loadState() {
      const request = ++polling.started
      try {
        const next = await api('/state')
        // A slow poll can still be the freshest response even if another poll has started.
        if (request <= polling.applied) return
        polling.applied = request
        const patch = { loaded: true, failed: false, dots: next.dots ?? [], tasks: next.tasks ?? [],
          flows: next.flows ?? [], schedules: next.schedules ?? [], timeZone: next.timeZone, telegram: next.telegram }
        if (polling.link && request >= polling.link.after) {
          patch.target = polling.link
          polling.link = null
        }
        store.set(patch)
      } catch {
        if (request === polling.started) store.set({ failed: true })
      }
    }

    async function toggleNotify() {
      const notify = store.get().notify
      if (!notify && await window.Notification.requestPermission() !== 'granted') throw Error('浏览器未允许通知，请检查站点权限。')
      window.localStorage.setItem(NOTIFY_KEY, notify ? 'off' : 'on')
      store.set({ notify: !notify })
    }

    function selectPanel(layout, id) {
      if (!layout) return false
      try { layout.selectPanel(id); return true } catch { return false }
    }

    function inboxSummary(data, pending) {
      const attention = data.flows.filter(needsAttention)
      const pendingSteps = new Set(attention.map(flow => flow.steps[flow.index].taskId))
      const requests = []
      let unseen = attention.length + data.dots.filter(dot => dot.takeover).length
      for (const task of data.tasks) {
        const request = pendingRequest(pending, task.sessionId)
        if (request && request.sessionId === task.sessionId &&
            ['approval', 'question', 'plan-review'].includes(request.kind)) {
          requests.push({ task, request })
        } else if (!task.seen && task.status !== 'running' && !pendingSteps.has(task.id)) {
          unseen++
        }
      }
      return { requests, unseen: unseen + requests.length }
    }

    // Sidebar panel row: the glyph toggles the page, so a second click returns
    // to the conversation instead of re-selecting the panel.
    function DotsGlyph({ size, active, layoutOf, source }) {
      const data = React.useSyncExternalStore(store.subscribe, store.get)
      const pending = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
      const summary = inboxSummary(data, pending)
      const previous = React.useRef(null)

      React.useEffect(() => {
        void loadState()
        const timer = setInterval(() => { void loadState() }, 15000)
        return () => clearInterval(timer)
      }, [])

      React.useEffect(() => {
        if (!data.loaded) return
        const prior = previous.current
        previous.current = data
        if (!prior || !data.notify || window.Notification?.permission !== 'granted') return
        const old = new Map([...prior.flows, ...prior.tasks].map(item => [item.id, item]))
        const notices = []
        for (const dot of data.dots) {
          if (dot.takeover && !prior.dots.some(d => d.takeover?.id === dot.takeover.id)) notices.push('云浏览器等待接管')
        }
        for (const flow of data.flows) {
          if (['review', 'error', 'done'].includes(flow.status) && old.get(flow.id)?.revision !== flow.revision) {
            notices.push('工作流' + FLOW_LABEL[flow.status])
          }
        }
        for (const task of data.tasks) {
          if (!task.flowId && !task.seen && ['done', 'error'].includes(task.status) &&
              old.get(task.id)?.endedAt !== task.endedAt) notices.push('任务' + T[task.status])
        }
        if (!notices.length) return
        try {
          const message = new window.Notification('Dots', {
            body: notices.length === 1 ? notices[0] : notices.length + ' 条任务和工作流更新',
            tag: 'dots-inbox',
          })
          message.onclick = () => { window.focus(); selectPanel(layoutOf(), PANEL_ID); message.close() }
        } catch { store.set({ notify: false }) }
      }, [data, layoutOf])

      React.useEffect(() => {
        const follow = () => {
          const match = /^#dots-takeover=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(window.location.hash)
          if (!match) return
          polling.link = { viewId: match[1], after: polling.started + 1 }
          window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
          void loadState()
        }
        follow()
        window.addEventListener('hashchange', follow)
        return () => window.removeEventListener('hashchange', follow)
      }, [])

      // A followed takeover link opens the page once its target has arrived,
      // so the page never mounts on the inbox and marks it read first.
      React.useEffect(() => {
        if (data.target) selectPanel(layoutOf(), PANEL_ID)
      }, [data.target, layoutOf])

      const toggle = (event) => {
        if (!layoutOf()) return
        event.preventDefault()
        event.stopPropagation()
        selectPanel(layoutOf(), active ? null : PANEL_ID)
      }

      const edge = size ?? 16
      return h('span', { className: 'dots-glyph', onClick: toggle },
        h('svg', { width: edge, height: edge, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
          h('circle', { cx: 3, cy: 8, r: 1.7, fill: 'currentColor' }),
          h('circle', { cx: 8, cy: 8, r: 1.7, fill: 'currentColor' }),
          h('circle', { cx: 13, cy: 8, r: 1.7, fill: 'currentColor' }),
        ),
        summary.unseen > 0 ? h('span', { className: 'dots-badge' }, summary.unseen > 9 ? '9+' : String(summary.unseen)) : null,
      )
    }

    // Main-panel page: the workspace expands into the central column while the
    // conversation stays intact behind the sidebar entry.
    function DotsPanel({ layoutOf, source, locale, workspaceFiles }) {
      const data = React.useSyncExternalStore(store.subscribe, store.get)
      const pending = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
      const summary = inboxSummary(data, pending)
      const target = data.target ?? null
      const close = () => { selectPanel(layoutOf(), null) }

      React.useEffect(() => {
        void loadState()
        const timer = setInterval(() => { void loadState() }, 2500)
        return () => { clearInterval(timer); void loadState() }
      }, [])

      // A followed takeover link is spent once the page has been left.
      React.useEffect(() => () => { store.set({ target: null }) }, [])

      // Opening the page is what marks the inbox read.
      React.useEffect(() => {
        if (target || !data.loaded) return
        const ids = data.tasks.filter(task => !task.seen).map(task => task.id)
        if (ids.length === 0) return
        void api('/task/seen', { ids }).then(() => loadState()).catch(() => {})
      }, [target, data.loaded, data.tasks])

      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') close() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [])

      const decisions = summary.requests.map(({ task, request }) => h(Decision, {
        key: task.id + ':' + request.key, task, request, source, locale,
      }))

      return h(React.Fragment, null,
        h('style', null, CSS),
        h(FileService.Provider, { value: workspaceFiles },
          h(DotsWorkspace, {
            target,
            dots: data.dots,
            tasks: data.tasks,
            flows: data.flows,
            schedules: data.schedules,
            timeZone: data.timeZone,
            telegram: data.telegram,
            notify: data.notify, toggleNotify,
            decisions,
            refresh: loadState,
            onClose: close,
          })),
      )
    }

    const CSS = `
/* Dots surfaces are mixed from the shell's label/overlay tokens instead of the
   layer tokens: light and dark themes share the same layer value, while a
   label-tinted mix stays visible in both. */
.dots-page{
  --dots-accent:var(--dsw-alias-brand-primary-new-colorprimary-new-color);
  --dots-surface:color-mix(in oklab,var(--dsw-alias-label-primary) 4%,var(--dsw-alias-bg-layer-1));
  --dots-surface-2:color-mix(in oklab,var(--dsw-alias-label-primary) 8%,var(--dsw-alias-bg-layer-1));
  --dots-surface-3:color-mix(in oklab,var(--dsw-alias-label-primary) 12%,var(--dsw-alias-bg-layer-1));
  --dots-hairline:color-mix(in oklab,var(--dsw-alias-label-primary) 10%,transparent);
  --dots-hairline-strong:color-mix(in oklab,var(--dsw-alias-label-primary) 18%,transparent);
  --dots-glow:color-mix(in oklab,var(--dots-accent) 16%,transparent);
  position:relative;display:flex;flex-direction:column;gap:14px;height:100%;min-height:0;box-sizing:border-box;padding:22px clamp(16px,3vw,36px);font-family:inherit;color:var(--dsw-alias-label-primary);
  background:
    radial-gradient(60% 52% at 4% -12%,color-mix(in oklab,var(--dots-accent) 20%,transparent),transparent 64%),
    radial-gradient(42% 40% at 100% 0%,color-mix(in oklab,var(--dots-accent) 12%,transparent),transparent 62%),
    linear-gradient(180deg,color-mix(in oklab,var(--dots-accent) 6%,var(--dsw-alias-bg-base)),var(--dsw-alias-bg-base) 46%)}
.dots-page::before{content:'';position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(40% 46% at 16% -6%,color-mix(in oklab,var(--dots-accent) 34%,transparent),transparent 70%),
    radial-gradient(34% 40% at 94% 4%,color-mix(in oklab,var(--dots-accent) 18%,transparent),transparent 72%);
  opacity:.55}
.dots-page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex:none;width:100%;max-width:1240px;margin-inline:auto}
.dots-page-title-row{display:flex;align-items:center;gap:12px}
.dots-page-mark{width:38px;height:38px;flex:0 0 38px;display:inline-flex;align-items:center;justify-content:center;border-radius:12px;font-size:10px;line-height:1;color:#fff;
  background:linear-gradient(140deg,var(--dots-accent),color-mix(in oklab,var(--dots-accent) 46%,#8b5cf6));
  box-shadow:0 12px 24px -16px color-mix(in oklab,var(--dots-accent) 80%,transparent),inset 0 1px 0 rgba(255,255,255,.35)}
.dots-page-title{margin:0;font-size:20px;font-weight:650;letter-spacing:-.015em;line-height:1.2}
.dots-page-sub{margin:5px 0 0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dots-panel{position:relative;flex:1;min-height:0;display:flex;width:100%;max-width:1240px;margin-inline:auto;overflow:hidden;border-radius:20px;
  border:1px solid var(--dots-hairline);
  background:color-mix(in oklab,var(--dsw-alias-bg-layer-1) 92%,transparent);
  backdrop-filter:blur(26px) saturate(1.15);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.18),0 30px 70px -40px rgba(0,0,0,.6),0 3px 12px rgba(0,0,0,.06)}
.dots-rail{width:244px;flex:0 0 244px;display:flex;flex-direction:column;gap:8px;padding:14px 12px;overflow-y:auto;
  background:var(--dots-surface);border-right:1px solid var(--dots-hairline)}
.dots-rail-label{padding:2px 4px 2px;font-size:10px;font-weight:700;letter-spacing:.09em;color:var(--dsw-alias-label-tertiary);text-transform:uppercase}
.dots-rail>.dots-ghost{justify-content:flex-start;width:100%;padding:9px 11px;border-radius:11px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);
  border:1px solid var(--dots-hairline);
  background:color-mix(in oklab,var(--dsw-alias-bg-overlay) 70%,transparent);transition:background .16s,border-color .16s,transform .16s,color .16s}
.dots-rail>.dots-ghost:hover{background:var(--dots-surface-3);border-color:var(--dots-hairline-strong);color:var(--dsw-alias-label-primary);transform:translateY(-1px)}
.dots-rail>.dots-primary{width:100%;padding:9px 12px;border-radius:11px;font-size:12px;font-weight:650}
.dots-list{display:flex;flex-direction:column;gap:4px;margin-bottom:auto;padding-bottom:6px}
.dots-row{display:flex;align-items:center;border-radius:12px;border:1px solid transparent;transition:background .16s,border-color .16s,box-shadow .16s}
.dots-row:hover{background:var(--dots-surface-2);border-color:var(--dots-hairline)}
.dots-row.is-active{
  background:linear-gradient(90deg,color-mix(in oklab,var(--dots-accent) 18%,transparent),color-mix(in oklab,var(--dots-accent) 4%,transparent) 76%);
  border-color:color-mix(in oklab,var(--dots-accent) 34%,transparent);
  box-shadow:inset 3px 0 0 var(--dots-accent)}
.dots-row-main{flex:1;min-width:0;display:flex;align-items:center;gap:9px;padding:8px 9px;border:0;background:transparent;color:inherit;font:inherit;font-size:13px;text-align:left;border-radius:12px;cursor:pointer}
.dots-row-main:focus-visible{outline:none;box-shadow:inset 0 0 0 2px color-mix(in oklab,var(--dots-accent) 55%,transparent)}
.dots-avatar{width:24px;height:24px;flex:0 0 24px;display:inline-flex;align-items:center;justify-content:center;border-radius:50%;font-size:12px;
  background:linear-gradient(140deg,color-mix(in oklab,var(--dots-accent) 24%,var(--dots-surface-2)),var(--dots-surface));
  border:1px solid var(--dots-hairline);box-shadow:inset 0 1px 0 rgba(255,255,255,.08)}
.dots-row-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.dots-routine-mark{font-size:10px;color:var(--dsw-alias-state-warn-primary)}
.dots-row-remove{width:24px;height:24px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;opacity:0;font-size:14px;line-height:1;transition:opacity .16s,background .16s,color .16s}
.dots-row:hover .dots-row-remove,.dots-row.is-active .dots-row-remove{opacity:1}
.dots-row-remove:hover{background:color-mix(in oklab,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary)}
.dots-glyph{position:relative;display:inline-flex;align-items:center;justify-content:center;color:inherit;cursor:pointer;transition:transform .14s ease,color .14s ease}
.dots-glyph:hover{color:var(--dsw-alias-label-primary);transform:translateY(-1px)}
.dots-badge{position:absolute;top:-5px;right:-5px;min-width:12px;height:12px;padding:0 3px;border-radius:999px;background:linear-gradient(180deg,#ff8a8a,var(--dsw-alias-state-error-primary));color:#fff;font-size:8px;line-height:12px;text-align:center;font-weight:700;box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1)}
.dots-main{flex:1;display:flex;flex-direction:column;min-width:0;padding:20px 22px;gap:14px;overflow-y:auto;background:var(--dots-surface)}
.dots-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding-bottom:14px;border-bottom:1px solid var(--dots-hairline)}
.dots-header-actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.dots-h2{margin:0;font-size:17px;font-weight:650;letter-spacing:-.01em}
.dots-brief{margin:5px 0 0;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);max-width:64ch;white-space:pre-wrap}
.dots-form,.dots-settings{display:flex;flex-direction:column;gap:10px;padding:14px;border-radius:14px;
  border:1px solid var(--dots-hairline);
  background:var(--dots-surface-2);
  box-shadow:0 8px 20px -18px rgba(0,0,0,.4)}
.dots-settings-actions{display:flex;gap:8px;flex-wrap:wrap}
.dots-notes{max-height:250px;overflow:auto;font-size:13px}
.dots-note{padding:9px 2px;border-bottom:1px solid var(--dots-hairline);overflow-wrap:anywhere}
.dots-note:last-child{border-bottom:0}
.dots-note small,.dots-settings small,.dots-search small{color:var(--dsw-alias-label-tertiary)}
.dots-search{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:12px}
.dots-search .dots-input{flex:1 1 240px;min-width:0}
.dots-search small{margin-left:auto}
.dots-panel select{background:var(--dots-surface-2);border:1px solid var(--dots-hairline);border-radius:10px;color:inherit;font-size:12px;padding:7px 9px;max-width:100%;transition:border-color .16s,box-shadow .16s}
.dots-panel select:focus-visible{outline:none;border-color:color-mix(in oklab,var(--dots-accent) 55%,transparent);box-shadow:0 0 0 3px var(--dots-glow)}
.dots-panel .dots-header-actions{flex-wrap:wrap}
.dots-routine{display:flex;flex-direction:column;gap:8px;padding-top:10px;border-top:1px dashed var(--dots-hairline-strong)}
.dots-check{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dots-check input{accent-color:var(--dots-accent)}
.dots-label{display:flex;flex-direction:column;gap:5px;font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary)}
.dots-input,.dots-textarea{width:100%;box-sizing:border-box;border:1px solid var(--dots-hairline);background:var(--dots-surface-2);color:var(--dsw-alias-label-primary);border-radius:10px;padding:9px 11px;font:inherit;font-size:13px;outline:none;transition:border-color .16s,box-shadow .16s,background .16s}
.dots-input::placeholder,.dots-textarea::placeholder{color:var(--dsw-alias-label-tertiary)}
.dots-input:hover,.dots-textarea:hover{border-color:var(--dots-hairline-strong)}
.dots-input:focus,.dots-textarea:focus{border-color:color-mix(in oklab,var(--dots-accent) 60%,transparent);box-shadow:0 0 0 3px var(--dots-glow);background:var(--dots-surface-2)}
.dots-textarea{resize:vertical;min-height:58px;line-height:1.55}
.dots-primary{border:1px solid color-mix(in oklab,var(--dots-accent) 65%,black 12%);border-radius:10px;color:#fff;font:inherit;font-size:12px;font-weight:650;padding:8px 14px;cursor:pointer;letter-spacing:.01em;
  background:linear-gradient(180deg,color-mix(in oklab,var(--dots-accent) 88%,#fff 12%),var(--dots-accent));
  box-shadow:0 8px 18px -10px color-mix(in oklab,var(--dots-accent) 80%,transparent),inset 0 1px 0 rgba(255,255,255,.28);
  transition:transform .12s ease,filter .12s ease,box-shadow .12s ease}
.dots-primary:hover:not(:disabled){transform:translateY(-1px);filter:brightness(1.05);box-shadow:0 12px 22px -10px color-mix(in oklab,var(--dots-accent) 85%,transparent),inset 0 1px 0 rgba(255,255,255,.3)}
.dots-primary:active:not(:disabled){transform:translateY(0);filter:brightness(.98)}
.dots-primary:disabled{opacity:.45;cursor:default;box-shadow:none}
.dots-ghost{border:1px solid transparent;border-radius:10px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:550;padding:7px 10px;cursor:pointer;transition:background .16s,color .16s,border-color .16s,transform .12s}
.dots-ghost:hover{background:var(--dots-surface-2);border-color:var(--dots-hairline);color:var(--dsw-alias-label-primary);transform:translateY(-1px)}
.dots-composer{position:relative;display:flex;flex-direction:column;gap:9px;padding:14px;border-radius:16px;
  border:1px solid var(--dots-hairline);
  background:var(--dots-surface-2);
  box-shadow:0 16px 36px -30px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.05);
  transition:border-color .18s,box-shadow .18s}
.dots-composer:focus-within{border-color:color-mix(in oklab,var(--dots-accent) 42%,transparent);box-shadow:0 0 0 4px color-mix(in oklab,var(--dots-accent) 10%,transparent),0 16px 36px -30px rgba(0,0,0,.55)}
.dots-composer .dots-input,.dots-composer .dots-textarea{background:color-mix(in oklab,var(--dsw-alias-bg-base) 55%,transparent)}
.dots-composer .dots-input:focus,.dots-composer .dots-textarea:focus{box-shadow:none;background:color-mix(in oklab,var(--dsw-alias-bg-base) 70%,transparent)}
.dots-composer-actions{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dots-hint{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dots-tasks{display:flex;flex-direction:column;gap:10px;padding-bottom:10px}
.dots-flows,.dots-flow-form,.dots-run{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;font-size:13px;overflow-wrap:anywhere}
.dots-flows>.dots-controls,.dots-run>.dots-controls:first-child{justify-content:space-between}
.dots-flow-form,.dots-run{border:1px solid var(--dots-hairline);padding:14px;border-radius:14px;background:var(--dsw-alias-bg-overlay);box-shadow:inset 0 1px 0 rgba(255,255,255,.04)}
.dots-flow-form textarea{margin-top:6px}
.dots-schedule{display:grid;gap:8px;min-width:0;border:1px solid var(--dots-hairline);border-radius:12px;padding:8px;background:var(--dots-surface-2)}
.dots-schedule input[type=time]{background:var(--dsw-alias-bg-overlay);color:inherit;padding:7px 9px;border-radius:9px;border:1px solid var(--dots-hairline)}
.dots-run ol{margin:0;padding-left:22px;line-height:1.9}
.dots-run summary{cursor:pointer;font-weight:600}
.dots-run p{white-space:pre-wrap;margin:4px 0}
.dots-browser{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;padding:12px;border-radius:14px;font-size:13px;
  border:1px solid var(--dots-hairline);
  background:var(--dots-surface-2);box-shadow:0 8px 20px -18px rgba(0,0,0,.4)}
.dots-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dots-controls strong{margin-right:auto;font-weight:650;letter-spacing:-.01em}
.dots-controls .dots-input{flex:1;min-width:100px}
.dots-address{white-space:nowrap;overflow:auto;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;padding:7px 9px;background:color-mix(in oklab,var(--dsw-alias-bg-base) 55%,transparent);border:1px solid var(--dots-hairline);border-radius:9px;color:var(--dsw-alias-label-secondary)}
.dots-tabs select{flex:1 1 160px;min-width:0;max-width:100%}
.dots-zoom button[aria-pressed=true]{background:color-mix(in oklab,var(--dots-accent) 16%,transparent);color:var(--dsw-alias-label-primary);box-shadow:inset 0 0 0 1px color-mix(in oklab,var(--dots-accent) 45%,transparent)}
.dots-zoom button{min-width:42px;min-height:38px}
.dots-viewport{width:100%;overflow:auto;border-radius:10px;background:#fff;border:1px solid var(--dots-hairline);box-shadow:inset 0 2px 10px rgba(0,0,0,.08)}
.dots-viewport.is-zoomed{max-height:60vh;max-height:60dvh;overscroll-behavior:contain}
.dots-viewport .dots-screen{height:auto;aspect-ratio:8/5;max-width:none;display:block;user-select:none;-webkit-touch-callout:none}
.dots-browser.is-wide{position:fixed;inset:0;z-index:2;align-content:start;overflow:auto;border-radius:0;border:0;padding:12px max(12px,calc((100vw - 1280px)/2));background:var(--dsw-alias-bg-base)}
.dots-browser.is-wide .dots-controls:first-child{position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-base);padding:6px;border-bottom:1px solid var(--dots-hairline)}
.dots-decision{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;padding:16px;border-radius:16px;font-size:13px;overflow-wrap:anywhere;
  border:1px solid color-mix(in oklab,var(--dots-accent) 42%,transparent);
  background:linear-gradient(180deg,color-mix(in oklab,var(--dots-accent) 9%,transparent),var(--dots-surface));
  box-shadow:0 18px 40px -32px color-mix(in oklab,var(--dots-accent) 60%,transparent)}
.dots-questions{display:grid;gap:10px;grid-template-columns:minmax(0,1fr)}
.dots-decision fieldset{display:grid;gap:6px;min-width:0;border:0;margin:0;padding:0}
.dots-decision legend{font-weight:650;padding:0 0 6px}
.dots-decision label{display:flex;gap:8px;align-items:baseline;padding:9px 10px;border-radius:10px;background:var(--dots-surface);border:1px solid transparent;transition:background .16s,border-color .16s}
.dots-decision label:hover{background:var(--dots-surface-2);border-color:var(--dots-hairline)}
.dots-decision .dots-pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;unicode-bidi:plaintext}
.dots-decision .dots-header-actions{justify-content:flex-end}
@media(max-width:700px){
  .dots-page{padding:10px;gap:10px}
  .dots-page-sub{display:none}
  .dots-panel{flex-direction:column;border-radius:16px}
  .dots-panel .dots-rail{width:auto;flex:0 0 auto;max-height:none;padding:10px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:6px;overflow:visible}
  .dots-panel .dots-rail-label{display:none}
  .dots-panel .dots-list{grid-column:1/-1;flex-direction:row;overflow-x:auto;margin:0;padding:0 0 2px;border:0;gap:6px}
  .dots-panel .dots-row{flex:0 0 auto;max-width:72vw}
  .dots-panel .dots-rail>.dots-ghost{width:auto;justify-content:center;padding:8px 10px;font-size:11.5px}
  .dots-panel .dots-rail>.dots-primary{grid-column:1/-1;width:auto}
  .dots-panel .dots-rail>.dots-form{grid-column:1/-1}
  .dots-panel .dots-task-time,.dots-panel .dots-hint{display:none}
  .dots-panel .dots-main{padding:14px}
  .dots-search{display:flex;flex-wrap:wrap;gap:6px}
  .dots-search .dots-input{flex:1 1 100%}
  .dots-search select{flex:1 1 132px}
  .dots-search .dots-check{font-size:11px}
  .dots-search small{display:none}
  .dots-header,.dots-task-head{flex-wrap:wrap}
  .dots-header-actions{flex-shrink:0}
}
.dots-task{position:relative;border:1px solid var(--dots-hairline);border-radius:14px;padding:12px 14px;background:var(--dots-surface-2);box-shadow:inset 0 1px 0 rgba(255,255,255,.04);transition:border-color .16s,box-shadow .16s,transform .16s}
.dots-task:hover{border-color:var(--dots-hairline-strong);box-shadow:0 16px 32px -28px rgba(0,0,0,.55);transform:translateY(-1px)}
.dots-task:has(.dots-chip.is-running){box-shadow:inset 3px 0 0 var(--dsw-alias-state-warn-primary),inset 0 1px 0 rgba(255,255,255,.04)}
.dots-task:has(.dots-chip.is-error){box-shadow:inset 3px 0 0 var(--dsw-alias-state-error-primary),inset 0 1px 0 rgba(255,255,255,.04)}
.dots-task:has(.dots-chip.is-done){box-shadow:inset 3px 0 0 color-mix(in oklab,var(--dsw-alias-state-success-primary) 70%,transparent),inset 0 1px 0 rgba(255,255,255,.04)}
.dots-task-head{display:flex;align-items:center;gap:8px}
.dots-star{border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font-size:13px;padding:0 2px;transition:color .14s,transform .14s}
.dots-star:hover{transform:scale(1.15)}
.dots-star.is-on{color:var(--dsw-alias-state-warn-primary)}
.dots-task-title{font-size:13px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;letter-spacing:-.01em}
.dots-task-time{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}
.dots-chip{font-size:11px;padding:3px 9px;border-radius:999px;white-space:nowrap;font-weight:650;letter-spacing:.01em;border:1px solid transparent}
.dots-chip.is-running{color:var(--dsw-alias-state-warn-primary);background:color-mix(in oklab,var(--dsw-alias-state-warn-primary) 15%,transparent)}
.dots-chip.is-done{color:var(--dsw-alias-state-success-primary);background:color-mix(in oklab,var(--dsw-alias-state-success-primary) 14%,transparent)}
.dots-chip.is-error{color:var(--dsw-alias-state-error-primary);background:color-mix(in oklab,var(--dsw-alias-state-error-primary) 15%,transparent)}
.dots-chip.is-cancelled{color:var(--dsw-alias-label-tertiary);background:var(--dots-surface-2)}
.dots-task-body{margin-top:10px;display:flex;flex-direction:column;gap:8px}
.dots-log{font-size:12px;line-height:1.65;padding:10px 12px;border:1px solid var(--dots-hairline);border-radius:12px;overflow-wrap:anywhere;background:var(--dots-surface-2)}
.dots-log summary{cursor:pointer;font-weight:650}
.dots-change,.dots-event{display:flex;align-items:center;gap:8px;padding:6px 0;border:0;color:inherit;background:transparent;font:inherit;text-align:left;width:100%}
.dots-change:not(:disabled){cursor:pointer}
.dots-change:not(:disabled):hover span:first-child{text-decoration:underline}
.dots-change span:first-child,.dots-event span:first-of-type{flex:1;min-width:0}
.dots-event time,.dots-event small{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dots-delivery{margin-top:5px;user-select:text}
.dots-log .dots-diff{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;user-select:text}
.dots-diff .is-add{color:var(--dsw-alias-state-success-primary)}
.dots-diff .is-del{color:var(--dsw-alias-state-error-primary)}
.dots-task-label{font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary)}
.dots-pre{margin:0;padding:10px 12px;border-radius:10px;background:var(--dots-surface);border:1px solid var(--dots-hairline);font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;max-height:220px;overflow:auto;font-family:inherit}
.dots-msgs{display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto}
.dots-msg{padding:9px 11px;border-radius:10px;font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word;border:1px solid var(--dots-hairline)}
.dots-msg.is-user{background:color-mix(in oklab,var(--dots-accent) 10%,transparent)}
.dots-msg.is-assistant{background:var(--dots-surface)}
.dots-follow{display:flex;gap:8px;align-items:center}
.dots-task-meta{font-size:10px;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.dots-empty{margin:0;padding:14px;border:1px dashed var(--dots-hairline-strong);border-radius:14px;font-size:12px;line-height:1.65;color:var(--dsw-alias-label-tertiary);background:transparent}
.dots-error{padding:10px 12px;border-radius:12px;font-size:12px;font-weight:550;border:1px solid color-mix(in oklab,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary);background:color-mix(in oklab,var(--dsw-alias-state-error-primary) 10%,transparent)}
.dots-rail::-webkit-scrollbar,.dots-main::-webkit-scrollbar{width:10px;height:10px}
.dots-rail::-webkit-scrollbar-thumb,.dots-main::-webkit-scrollbar-thumb{background:color-mix(in oklab,var(--dsw-alias-label-tertiary) 28%,transparent);border-radius:999px;border:2px solid transparent;background-clip:padding-box}
.dots-rail::-webkit-scrollbar-thumb:hover,.dots-main::-webkit-scrollbar-thumb:hover{background:color-mix(in oklab,var(--dsw-alias-label-tertiary) 45%,transparent);background-clip:padding-box}
.dots-rail::-webkit-scrollbar-track,.dots-main::-webkit-scrollbar-track{background:transparent}
@media (prefers-reduced-motion: reduce){.dots-page *,.dots-glyph{transition:none!important;transform:none!important}}
`

    return {
      inject: ['slots', 'uiSession', 'locale', 'remote', 'remote.workspaceFiles'],
      apply(ctx) {
        // ctx.layout arrives with the shell, so resolve it on use rather than
        // at apply time; the entry still renders where it is not composed.
        const layoutOf = () => ctx.get('layout')
        const source = ctx.uiSession.pendingInteractions ?? ctx.uiSession.sessionStatus
        const workspaceFiles = ctx.remote.workspaceFiles
        // The panel row opens the page in the main column; the glyph click
        // handler above returns to the conversation on a second click.
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          label: 'Dots',
        }, (props) => h(DotsGlyph, { size: props.size, active: props.active, layoutOf, source })))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, () => h(DotsPanel, { layoutOf, source, locale: ctx.locale, workspaceFiles })))
      },
    }
  },
})
