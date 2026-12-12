'use strict'
// Koneksi RabbitMQ dengan auto-reconnect + nama topologi bersama (lihat contracts/asyncapi.yaml).
const amqp = require('amqplib')
const { sleep } = require('./db')

const TOPOLOGY = Object.freeze({
  exchange: 'agentris.events',
  deadLetterExchange: 'agentris.events.dlx',
  saleRecordedKey: 'sale.recorded',
  deadLetterKey: 'sale.recorded.dead',
  reportQueue: 'report.sale-recorded',
  reportRetryQueue: 'report.sale-recorded.retry',
  reportDlq: 'report.sale-recorded.dlq',
})

function createRabbitConnection({ url, logger, confirm = false, onChannel, reconnectDelayMs = 2000 }) {
  let connection = null
  let channel = null
  let stopped = false
  let connecting = null

  async function connectOnce() {
    connection = await amqp.connect(url)
    connection.on('error', (err) => logger.warn('rabbitmq_connection_error', { error: err.message }))
    connection.on('close', () => {
      channel = null
      connection = null
      if (!stopped) {
        logger.warn('rabbitmq_connection_closed_reconnecting')
        scheduleReconnect()
      }
    })
    const ch = confirm ? await connection.createConfirmChannel() : await connection.createChannel()
    ch.on('error', (err) => logger.warn('rabbitmq_channel_error', { error: err.message }))
    if (onChannel) await onChannel(ch)
    channel = ch
    logger.info('rabbitmq_connected')
  }

  async function connectWithRetry() {
    for (let attempt = 1; !stopped; attempt += 1) {
      try {
        await connectOnce()
        return
      } catch (err) {
        logger.warn('rabbitmq_connect_failed', { attempt, error: err.message })
        if (connection) await connection.close().catch(() => {})
        connection = null
        await sleep(Math.min(reconnectDelayMs * attempt, 10000))
      }
    }
  }

  function scheduleReconnect() {
    if (connecting) return
    connecting = connectWithRetry().finally(() => {
      connecting = null
    })
  }

  return {
    async start() {
      stopped = false
      await connectWithRetry()
    },
    getChannel: () => channel,
    isConnected: () => Boolean(channel),
    async close() {
      stopped = true
      if (connection) await connection.close().catch(() => {})
      connection = null
      channel = null
    },
  }
}

module.exports = { TOPOLOGY, createRabbitConnection }
