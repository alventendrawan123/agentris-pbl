'use strict'
const {
  createLogger,
  createMetrics,
  createPool,
  waitForDatabase,
  createRabbitConnection,
  TOPOLOGY,
} = require('@agentris/shared')
const { migrate, createReportRepository } = require('./repository')
const { createSaleRecordedConsumer } = require('./consumer')
const { createApp } = require('./app')

const num = (value, fallback) => (value === undefined || value === '' ? fallback : Number(value))

function loadConfig(overrides = {}) {
  const env = process.env
  return {
    port: num(env.PORT, 3003),
    databaseUrl: env.DATABASE_URL,
    amqpUrl: env.AMQP_URL,
    jwtSecret: env.JWT_SECRET,
    maxRetries: num(env.CONSUMER_MAX_RETRIES, 3),
    retryDelayMs: num(env.CONSUMER_RETRY_DELAY_MS, 3000),
    dlqPollMs: num(env.DLQ_POLL_MS, 5000),
    ...overrides,
  }
}

async function start(overrides = {}) {
  const config = loadConfig(overrides)
  const logger = createLogger('report-service')
  const metrics = createMetrics('report-service', { collectDefaults: process.env.NODE_ENV !== 'test' })
  const pool = createPool(config.databaseUrl)
  await waitForDatabase(pool, logger)
  await migrate(pool)

  const repo = createReportRepository(pool)
  const consumer = createSaleRecordedConsumer({
    repo,
    logger,
    metrics,
    maxRetries: config.maxRetries,
    retryDelayMs: config.retryDelayMs,
  })
  const rabbit = createRabbitConnection({ url: config.amqpUrl, logger, onChannel: (ch) => consumer.setup(ch) })
  await rabbit.start()

  // Kedalaman DLQ diekspos sebagai metric & di /health supaya pesan gagal terlihat di Grafana.
  const dlqGauge = metrics.gauge('report_dlq_messages', 'Jumlah pesan di dead-letter queue')
  let dlqDepth = 0
  async function pollDlq() {
    const channel = rabbit.getChannel()
    if (!channel) return
    try {
      const { messageCount } = await channel.checkQueue(TOPOLOGY.reportDlq)
      dlqDepth = messageCount
      dlqGauge.set(messageCount)
    } catch (err) {
      logger.warn('dlq_check_failed', { error: err.message })
    }
  }
  await pollDlq()
  const dlqTimer = setInterval(pollDlq, config.dlqPollMs)
  dlqTimer.unref()

  const app = createApp({ repo, pool, rabbit, getDlqDepth: () => dlqDepth, logger, metrics, jwtSecret: config.jwtSecret })
  const server = await new Promise((resolve) => {
    const s = app.listen(config.port, () => resolve(s))
  })
  logger.info('service_started', { port: server.address().port })

  return {
    app,
    server,
    port: server.address().port,
    pollDlq,
    async close() {
      clearInterval(dlqTimer)
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections() // putus koneksi keep-alive agar shutdown cepat
      await closed
      await rabbit.close()
      await pool.end()
    },
  }
}

if (require.main === module) {
  start().then((svc) => {
    const shutdown = () => svc.close().then(() => process.exit(0))
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
  }).catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

module.exports = { start, loadConfig }
