import { createHash, randomBytes } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, relative, resolve } from 'node:path'

const limit = 8 * 1024 * 1024
const lifetime = 10 * 60 * 1000
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// Only direct children of a dedicated export directory, never paths supplied in chat.
async function readExport(root, cwd, path) {
  const full = resolve(cwd, path)
  const name = basename(full)
  if (relative(root, dirname(full)) || name.length > 80 || /^[. ]|[<>:"|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
      !/\.(pdf|docx|pptx|xlsx|csv|txt|md|png|jpe?g|webp)$/i.test(name)) return
  const before = await lstat(full)
  if (!before.isFile() || before.nlink !== 1 || before.size > limit || !before.size ||
      relative(root, await realpath(full)) !== name) return
  const handle = await open(full, 'r')
  try {
    const stat = await handle.stat()
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.nlink !== 1 || stat.size !== before.size) return
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) return
      offset += bytesRead
    }
    if ((await handle.stat()).size !== bytes.length) return
    return { name, bytes, hash: digest(bytes) }
  } finally { await handle.close() }
}

export function exportTickets() {
  const tickets = new Map()
  async function list(task, root, signal) {
    if (!root) return '未开启文件取回。请在主机配置 exportDir 后重新读取。'
    if (task.status !== 'done' || !task.telegram.cwd) return '暂无可取回的已完成交付物。'
    const { id, generation, telegram } = task
    const rows = []
    for (const { path } of task.activity?.files ?? []) {
      if (signal.aborted || generation !== task.generation) return '任务已更新，请重新查询。'
      const file = await readExport(root, telegram.cwd, path).catch(() => null)
      if (!file) continue
      const key = randomBytes(6).toString('hex')
      if (tickets.size >= 150) tickets.delete(tickets.keys().next().value)
      tickets.set(key, { id, generation, path, hash: file.hash, expires: Date.now() + lifetime })
      rows.push(file.name + ' (' + Math.ceil(file.bytes.length / 1024) + ' KiB)\n/file ' + key)
    }
    return rows.length ? '10 分钟内发送对应命令取回文件，每个码仅限一次。\n' + rows.join('\n') :
      '没有符合条件的文件。仅支持导出目录下不超过 8 MiB 的文档和图片。'
  }
  async function take(key, root, tasks) {
    const ticket = tickets.get(key)
    tickets.delete(key)
    if (!ticket || !root || ticket.expires <= Date.now()) return
    const task = tasks.find(t => t.id === ticket.id)
    if (!task || task.status !== 'done' || task.generation !== ticket.generation ||
        !task.activity?.files?.some(f => f.path === ticket.path)) return
    const file = await readExport(root, task.telegram.cwd, ticket.path).catch(() => null)
    if (file?.hash === ticket.hash && task.generation === ticket.generation) return { task, file }
  }
  return { list, take, clear: () => tickets.clear() }
}
