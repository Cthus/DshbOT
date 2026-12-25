/**
 * Single non-reentrant scheduler loop for recurring Dot schedules.
 */

export function localTimeParts(nowMs, timeZone = 'Asia/Hong_Kong') {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  })
  const parts = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]))
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }
  const hh = parts.hour === '24' ? '00' : parts.hour
  return {
    dayKey: `${parts.year}-${parts.month}-${parts.day}`,
    hhmm: `${hh}:${parts.minute}`,
    weekday: weekdayMap[parts.weekday] ?? 1,
  }
}

export function createScheduler({ db, timeZone = 'Asia/Hong_Kong', tickMs = 30000, onFire, onHeartbeat }) {
  let timer = null
  let busy = false

  async function tick() {
    if (busy) return
    busy = true
    try {
      onHeartbeat?.()
      const { dayKey, hhmm, weekday } = localTimeParts(Date.now(), timeZone)
      const schedules = db.schedules.list()
      for (const sch of schedules) {
        if (!sch.enabled) continue
        if (sch.lastFiredDay === dayKey) continue
        if (sch.timeHhmm !== hhmm) continue
        if (!sch.weekdays.includes(weekday)) continue
        db.schedules.update(sch.id, { lastFiredDay: dayKey })
        await onFire(sch)
        break
      }
    } catch {
      /* errors are reported via run status */
    } finally {
      busy = false
    }
  }

  return {
    start() {
      if (timer) return
      timer = setInterval(() => void tick(), tickMs)
      timer.unref?.()
    },
    stop() {
      if (!timer) return
      clearInterval(timer)
      timer = null
    },
    tickNow: tick,
  }
}
