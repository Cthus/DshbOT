import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const FILE = 'state.json'

export function emptyState() {
  return { version: 1, keys: [], dots: [] }
}

/**
 * Single-file JSON store. Writes are serialized and land through rename so a
 * crash can never leave a half-written state file behind.
 */
export class Store {
  constructor(directory) {
    this.directory = directory
    this.file = join(directory, FILE)
    this.state = emptyState()
    this.queue = Promise.resolve()
  }

  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'))
      this.state = {
        version: 1,
        keys: Array.isArray(raw?.keys) ? raw.keys : [],
        dots: Array.isArray(raw?.dots) ? raw.dots : [],
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return this
  }

  save() {
    const next = this.queue.then(async () => {
      const temporary = `${this.file}.${process.pid}.tmp`
      await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 })
      await rename(temporary, this.file)
    })
    this.queue = next.catch(() => {})
    return next
  }
}
