'use strict'
// Publisher outbox: mengambil event yang belum terkirim lalu publish ke RabbitMQ
// memakai confirm channel. Jika broker mati, event tetap aman di database dan
// dicoba lagi pada siklus berikutnya (at-least-once delivery -> consumer harus idempoten).
const { context, propagation, ROOT_CONTEXT } = require('@opentelemetry/api')
const { TOPOLOGY } = require('@agentris/shared')

function createOutboxPublisher({ pool, rabbit, logger, metrics, intervalMs = 1000, batchSize = 50 }) {
  const published = metrics?.counter('events_published_total', 'Event yang berhasil dipublikasikan ke RabbitMQ', ['event_type'])
  const publishErrors = metrics?.counter('events_publish_errors_total', 'Kegagalan publish event (akan dicoba ulang)')
  const pending = metrics?.gauge('sales_outbox_pending', 'Jumlah event di outbox yang belum terkirim')

  let timer = null
  let running = null

  async function publishOne(channel, row) {
    const parent = propagation.extract(ROOT_CONTEXT, row.trace_headers || {})
    await context.with(parent, async () => {
      channel.publish(TOPOLOGY.exchange, row.routing_key, Buffer.from(JSON.stringify(row.payload)), {
        persistent: true,
        contentType: 'application/json',
        messageId: row.event_id,
        type: row.payload.eventType,
        timestamp: Math.floor(Date.now() / 1000),
        appId: 'sales-service',
      })
      await channel.waitForConfirms()
    })
  }

  async function flushOnce() {
    const channel = rabbit.getChannel()
    if (!channel) return 0
    const client = await pool.connect()
    let sent = 0
    try {
      await client.query('BEGIN')
      const { rows } = await client.query(
        `SELECT * FROM outbox WHERE published_at IS NULL ORDER BY created_at
         LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [batchSize],
      )
      for (const row of rows) {
        try {
          await publishOne(channel, row)
          await client.query('UPDATE outbox SET published_at = NOW(), attempts = attempts + 1 WHERE event_id = $1', [row.event_id])
          published?.inc({ event_type: row.payload.eventType })
          logger.info('event_published', { event_id: row.event_id, routing_key: row.routing_key, id_transaksi: row.payload.data?.idTransaksi })
          sent += 1
        } catch (err) {
          await client.query('UPDATE outbox SET attempts = attempts + 1 WHERE event_id = $1', [row.event_id])
          publishErrors?.inc()
          logger.warn('event_publish_failed', { event_id: row.event_id, error: err.message })
          break
        }
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      logger.warn('outbox_flush_failed', { error: err.message })
    } finally {
      client.release()
    }
    return sent
  }

  async function refreshPendingGauge() {
    if (!pending) return
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM outbox WHERE published_at IS NULL')
    pending.set(rows[0].n)
  }

  // Satu flush berjalan pada satu waktu dalam proses ini; antar-proses dijaga SKIP LOCKED.
  function flush() {
    if (!running) {
      running = flushOnce()
        .then(async (n) => {
          await refreshPendingGauge().catch(() => {})
          return n
        })
        .finally(() => {
          running = null
        })
    }
    return running
  }

  return {
    flush,
    start() {
      timer = setInterval(() => {
        flush().catch(() => {})
      }, intervalMs)
      timer.unref()
    },
    async stop() {
      clearInterval(timer)
      if (running) await running.catch(() => {})
    },
  }
}

module.exports = { createOutboxPublisher }
