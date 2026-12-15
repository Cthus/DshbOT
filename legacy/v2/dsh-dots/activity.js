// Keep a bounded, content-free tool log. Never persist raw arguments, results or file diffs.
export function readActivity(events, task, workspace) {
  const timeline = []
  const calls = new Map()
  const files = new Map()
  let changes = task.activity?.changes ?? null
  let latest
  const finish = (status, time) => {
    for (const row of calls.values()) {
      row.status = status
      row.end = time
    }
    calls.clear()
  }
  for (const { type, seq, data, time } of events) {
    if (!data) continue
    const row = { seq, time, turn: data.turn }
    switch (type) {
      case 'turn/start':
        finish('interrupted', time)
        timeline.push({ ...row, kind: 'start' })
        break
      case 'tool/call': {
        const call = { ...row, kind: 'tool', name: String(data.name).slice(0, 120), status: 'running' }
        calls.set(data.callId, call)
        timeline.push(call)
        break
      }
      case 'tool/result': {
        const id = data.message?.toolCallId
        const call = calls.get(id)
        if (!call) break
        call.status = data.message.isError || data.error ? 'error' : 'done'
        call.end = time
        calls.delete(id)
        break
      }
      case 'deliverables/presented':
        for (const file of data.files ?? []) {
          if (!file?.path || typeof file.path !== 'string') continue
          files.delete(file.path)
          files.set(file.path, { path: file.path, description: String(file.description ?? '').slice(0, 500), turn: data.turn })
        }
        break
      case 'workspace/changes':
        latest = row
        break
      case 'turn/end':
        finish('interrupted', time)
        timeline.push({ ...row, kind: 'end', status: data.reason?.kind === 'completed' ? 'done'
          : data.reason?.kind === 'aborted' ? 'cancelled' : 'error' })
        break
    }
  }
  if (task.status !== 'running') finish('interrupted', task.endedAt)
  if (latest) {
    const summary = workspace?.summary(task.sessionId, latest.seq)
    if (summary) {
      changes = {
        seq: latest.seq, turn: summary.turn, total: summary.total, added: summary.added, deleted: summary.deleted,
        files: summary.files.slice(0, 50).map(({ display, added, deleted, binary, oversized }) =>
          ({ display, added, deleted, binary, oversized })),
      }
    } else if (changes?.seq !== latest.seq) changes = null
  }
  return { timeline: timeline.slice(-50), total: timeline.length, files: [...files.values()].slice(-30),
    fileCount: files.size, changes }
}

export async function readDiff(workspace, task, { seq, index }) {
  const changes = task.activity?.changes
  if (!changes || changes.seq !== seq || !Number.isSafeInteger(index) || index < 0 ||
      index >= changes.files.length) throw Error('文件列表已更新，请重新展开任务。')
  const summary = workspace?.summary(task.sessionId, seq)
  if (!summary || summary.files[index]?.display !== changes.files[index].display) {
    throw Error('会话已释放，当前只保留文件改动统计。')
  }
  const diff = await workspace.diff(task.sessionId, seq, index, AbortSignal.timeout(10000))
  if (diff?.kind !== 'text') throw Error('此文件暂无可用的文本差异。')
  const lines = []
  let remaining = 60000
  for (const hunk of diff.hunks) {
    lines.push('@@ -' + hunk.oldStart + ',' + hunk.oldLines + ' +' + hunk.newStart + ',' + hunk.newLines + ' @@')
    for (const line of hunk.lines) {
      remaining -= line.length + 1
      if (remaining < 0 || lines.length >= 800) return { lines, truncated: true }
      lines.push(line)
    }
  }
  return { lines, truncated: false }
}
