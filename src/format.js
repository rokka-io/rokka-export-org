/**
 * A tiny concurrency limiter plus output formatting, so we do not need a
 * dependency for either.
 */

/** Run `tasks` (thunks) with at most `limit` in flight, preserving order. */
async function pLimit(limit, tasks) {
  const results = new Array(tasks.length)
  let next = 0

  async function worker() {
    while (next < tasks.length) {
      const index = next++
      results[index] = await tasks[index]()
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, worker),
  )
  return results
}

function bytes(n) {
  if (n == null || Number.isNaN(n)) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = Number(n)
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`
}

function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h) return `${h}h ${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`
  if (m) return `${m}m ${String(sec).padStart(2, '0')}s`
  return `${sec}s`
}

function num(n) {
  return Number(n || 0).toLocaleString('en-US')
}

/** Fixed-width console table. `columns` is [{key, label, align?}]. */
function table(columns, rows) {
  if (rows.length === 0) return '  (none)'

  const widths = columns.map(col =>
    Math.max(
      col.label.length,
      ...rows.map(row => String(row[col.key] ?? '').length),
    ),
  )

  const line = cells =>
    '  ' +
    cells
      .map((cell, i) =>
        columns[i].align === 'right'
          ? String(cell).padStart(widths[i])
          : String(cell).padEnd(widths[i]),
      )
      .join('  ')
      .trimEnd()

  return [
    line(columns.map(c => c.label)),
    line(widths.map(w => '-'.repeat(w))),
    ...rows.map(row => line(columns.map(c => row[c.key] ?? ''))),
  ].join('\n')
}

/**
 * A one-line progress display, rewritten in place on a TTY and throttled so it
 * never becomes the bottleneck. On a non-TTY (nohup, CI) nothing is written
 * here — the caller logs one line per page instead, so the log stays readable.
 */
function createProgress({ quiet = false, stream = process.stderr } = {}) {
  const isTty = Boolean(stream.isTTY) && !quiet
  let last = 0
  let width = 0

  function render(text, force) {
    if (!isTty) return
    const now = Date.now()
    if (!force && now - last < 500) return
    last = now
    const padded = text.padEnd(width)
    width = Math.max(width, text.length)
    stream.write('\r' + padded)
  }

  function clear() {
    if (!isTty || width === 0) return
    stream.write('\r' + ' '.repeat(width) + '\r')
    width = 0
  }

  return { render, clear, isTty }
}

module.exports = { pLimit, bytes, duration, num, table, createProgress }
