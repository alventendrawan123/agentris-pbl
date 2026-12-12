'use strict'
// Consumer event `sale.recorded` dengan fault handling:
//   gagal -> kirim ke retry queue (TTL = jeda) -> kembali ke queue utama -> ... maks N kali
//   masih gagal -> nack(requeue=false) -> dead-letter exchange -> DLQ (untuk investigasi manual)
// Idempotensi dijamin repository (processed_events) karena delivery bersifat at-least-once.
const path = require('node:path')
const Ajv = require('ajv')
const addFormats = require('ajv-formats')
const { TOPOLOGY } = require('@agentris/shared')
const schema = require(path.resolve(__dirname, '../../../contracts/events/sale-recorded.schema.json'))

const ajv = new Ajv({ allErrors: true })
addFormats(ajv)
const validateEvent = ajv.compile(schema)

class InvalidEventError extends Error {
  constructor(errors) {
    super(`Event tidak sesuai kontrak: ${ajv.errorsText(errors)}`)
    this.name = 'InvalidEventError'
  }
}

function parseEvent(content) {
  let event
  try {
    event = JSON.parse(content.toString('utf8'))
  } catch {
    throw new InvalidEventError([{ message: 'payload bukan JSON' }])
  }
  if (!validateEvent(event)) throw new InvalidEventError(validateEvent.errors)
  return event
}

// Keputusan murni (mudah di-unit test): ulangi selama jatah retry masih ada.
function decideFailureAction(retryCount, maxRetries) {
  return retryCount < maxRetries ? 'retry' : 'dead-letter'
}

async function assertTopology(channel, { retryDelayMs }) {
  await channel.assertExchange(TOPOLOGY.exchange, 'topic', { durable: true })
  await channel.assertExchange(TOPOLOGY.deadLetterExchange, 'direct', { durable: true })
  await channel.assertQueue(TOPOLOGY.reportQueue, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': TOPOLOGY.deadLetterExchange,
      'x-dead-letter-routing-key': TOPOLOGY.deadLetterKey,
    },
  })
  await channel.bindQueue(TOPOLOGY.reportQueue, TOPOLOGY.exchange, TOPOLOGY.saleRecordedKey)
  await channel.assertQueue(TOPOLOGY.reportRetryQueue, {
    durable: true,
    arguments: {
      'x-message-ttl': retryDelayMs,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': TOPOLOGY.reportQueue,
    },
  })
  await channel.assertQueue(TOPOLOGY.reportDlq, { durable: true })
  await channel.bindQueue(TOPOLOGY.reportDlq, TOPOLOGY.deadLetterExchange, TOPOLOGY.deadLetterKey)
}

function createSaleRecordedConsumer({ repo, logger, metrics, maxRetries = 3, retryDelayMs = 3000, prefetch = 10 }) {
  const consumed = metrics?.counter('events_consumed_total', 'Event diproses report-service', ['result'])
  const lag = metrics?.gauge('report_event_lag_seconds', 'Selisih waktu occurredAt event dengan saat diproses')

  async function handle(channel, msg) {
    const headers = msg.properties.headers || {}
    const retryCount = Number(headers['x-retry-count'] || 0)
    try {
      const event = parseEvent(msg.content)
      const result = await repo.applySaleRecorded(event)
      consumed?.inc({ result })
      lag?.set((Date.now() - Date.parse(event.occurredAt)) / 1000)
      logger.info('event_consumed', {
        event_id: event.eventId,
        id_transaksi: event.data.idTransaksi,
        result,
        retry_count: retryCount,
      })
      channel.ack(msg)
    } catch (err) {
      const action = decideFailureAction(retryCount, maxRetries)
      if (action === 'retry') {
        channel.sendToQueue(TOPOLOGY.reportRetryQueue, msg.content, {
          persistent: true,
          contentType: msg.properties.contentType,
          messageId: msg.properties.messageId,
          headers: { ...headers, 'x-retry-count': retryCount + 1, 'x-last-error': err.message.slice(0, 200) },
        })
        channel.ack(msg)
        consumed?.inc({ result: 'retry' })
        logger.warn('event_retry_scheduled', {
          message_id: msg.properties.messageId,
          retry_count: retryCount + 1,
          max_retries: maxRetries,
          delay_ms: retryDelayMs,
          error: err.message,
        })
      } else {
        channel.nack(msg, false, false) // -> dead-letter exchange -> DLQ
        consumed?.inc({ result: 'dead_lettered' })
        logger.error('event_dead_lettered', {
          message_id: msg.properties.messageId,
          retry_count: retryCount,
          error: err.message,
        })
      }
    }
  }

  return {
    async setup(channel) {
      await assertTopology(channel, { retryDelayMs })
      await channel.prefetch(prefetch)
      await channel.consume(TOPOLOGY.reportQueue, (msg) => {
        if (msg) handle(channel, msg)
      })
      logger.info('consumer_started', { queue: TOPOLOGY.reportQueue, max_retries: maxRetries, retry_delay_ms: retryDelayMs })
    },
    handle,
  }
}

module.exports = { createSaleRecordedConsumer, decideFailureAction, parseEvent, InvalidEventError, assertTopology }
