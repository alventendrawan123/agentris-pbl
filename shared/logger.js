'use strict'
// Logger JSON terstruktur. Setiap baris memuat trace_id/span_id aktif (OpenTelemetry)
// sehingga log di Loki bisa dilompatkan ke trace di Jaeger.
// Jika LOKI_URL diset, log juga dikirim batch ke Loki (centralized logging).
const { trace, context } = require('@opentelemetry/api')
const { suppressTracing } = require('@opentelemetry/core')

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
const FLUSH_INTERVAL_MS = 1000
const MAX_BATCH = 500

const lokiQueue = []
let flushTimer = null
let lokiErrors = 0

function lokiUrl() {
  return process.env.LOKI_URL
}

async function flushToLoki() {
  const url = lokiUrl()
  if (!url || lokiQueue.length === 0) return
  const batch = lokiQueue.splice(0, MAX_BATCH)
  const streams = new Map()
  for (const { service, level, ts, line } of batch) {
    const key = `${service}|${level}`
    if (!streams.has(key)) streams.set(key, { stream: { service, level, app: 'agentris-pbl' }, values: [] })
    streams.get(key).values.push([ts, line])
  }
  try {
    // suppressTracing: pengiriman log jangan ikut menjadi span.
    await context.with(suppressTracing(context.active()), () =>
      fetch(`${url}/loki/api/v1/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ streams: [...streams.values()] }),
        signal: AbortSignal.timeout(3000),
      }),
    )
  } catch {
    lokiErrors += 1
  }
}

function ensureFlushTimer() {
  if (flushTimer || !lokiUrl()) return
  flushTimer = setInterval(() => {
    flushToLoki()
  }, FLUSH_INTERVAL_MS)
  flushTimer.unref()
}

function serializeError(err) {
  if (!(err instanceof Error)) return err
  return { name: err.name, message: err.message, code: err.code, stack: err.stack }
}

function createLogger(service) {
  const minLevel = LEVELS[process.env.LOG_LEVEL || 'info'] ?? LEVELS.info
  const silent = process.env.LOG_SILENT === 'true'
  ensureFlushTimer()

  function write(level, msg, fields = {}) {
    if (LEVELS[level] < minLevel) return
    const entry = { ts: new Date().toISOString(), level, service, msg }
    for (const [key, value] of Object.entries(fields)) {
      entry[key] = value instanceof Error ? serializeError(value) : value
    }
    const spanContext = trace.getSpan(context.active())?.spanContext()
    if (spanContext && trace.isSpanContextValid(spanContext)) {
      entry.trace_id = spanContext.traceId
      entry.span_id = spanContext.spanId
    }
    const line = JSON.stringify(entry)
    if (!silent) process.stdout.write(`${line}\n`)
    if (lokiUrl()) {
      // Timestamp Loki dalam nanodetik (string agar tidak kehilangan presisi).
      lokiQueue.push({ service, level, ts: `${Date.now()}000000`, line })
      if (lokiQueue.length >= MAX_BATCH) flushToLoki()
    }
  }

  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    flush: flushToLoki,
    stats: () => ({ lokiQueued: lokiQueue.length, lokiErrors }),
  }
}

module.exports = { createLogger }
