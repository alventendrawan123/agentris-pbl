'use strict'
const axios = require('axios')
const {
  createLogger,
  createMetrics,
  createPool,
  waitForDatabase,
  createRabbitConnection,
  TOPOLOGY,
} = require('@agentris/shared')
const { migrate, seedUsers, createSalesRepository, createMenuCache } = require('./repository')
const { createCatalogClient } = require('./catalogClient')
const { createOutboxPublisher } = require('./outbox')
const { createApp } = require('./app')

const num = (value, fallback) => (value === undefined || value === '' ? fallback : Number(value))

function loadConfig(overrides = {}) {
  const env = process.env
  return {
    port: num(env.PORT, 3002),
    databaseUrl: env.DATABASE_URL,
    amqpUrl: env.AMQP_URL,
    catalogUrl: env.CATALOG_URL || 'http://catalog-service:3001',
    jwtSecret: env.JWT_SECRET,
    jwtExpiresInSeconds: num(env.JWT_EXPIRES_IN_SECONDS, 900),
    loginRateLimitMax: num(env.LOGIN_RATE_LIMIT_MAX, 10),
    outboxIntervalMs: num(env.OUTBOX_INTERVAL_MS, 1000),
    users: [
      { id: 'U001', nama: 'Pak Tris', role: 'owner', email: env.OWNER_EMAIL, password: env.OWNER_PASSWORD },
      { id: 'U002', nama: 'Kasir Warung', role: 'kasir', email: env.KASIR_EMAIL, password: env.KASIR_PASSWORD },
    ],
    breaker: {
      requestTimeoutMs: num(env.CATALOG_TIMEOUT_MS, 800),
      retries: num(env.CATALOG_RETRIES, 2),
      resetTimeoutMs: num(env.BREAKER_RESET_TIMEOUT_MS, 10000),
      errorThresholdPercentage: num(env.BREAKER_ERROR_THRESHOLD, 50),
      volumeThreshold: num(env.BREAKER_VOLUME_THRESHOLD, 3),
    },
    ...overrides,
  }
}

async function start(overrides = {}) {
  const config = loadConfig(overrides)
  const logger = createLogger('sales-service')
  const metrics = createMetrics('sales-service', { collectDefaults: process.env.NODE_ENV !== 'test' })
  const pool = createPool(config.databaseUrl)
  await waitForDatabase(pool, logger)
  await migrate(pool)
  await seedUsers(pool, config.users)

  const rabbit = createRabbitConnection({
    url: config.amqpUrl,
    logger,
    confirm: true,
    onChannel: (ch) => ch.assertExchange(TOPOLOGY.exchange, 'topic', { durable: true }),
  })
  // Tidak ditunggu: service tetap bisa menerima nota walau broker belum siap (outbox).
  const rabbitReady = rabbit.start()

  const repo = createSalesRepository(pool)
  const catalog = createCatalogClient({
    http: axios.create(),
    baseUrl: config.catalogUrl,
    cache: createMenuCache(pool),
    logger,
    metrics,
    options: config.breaker,
  })
  const outbox = createOutboxPublisher({ pool, rabbit, logger, metrics, intervalMs: config.outboxIntervalMs })
  outbox.start()

  const app = createApp({ repo, catalog, outbox, pool, rabbit, logger, metrics, config })
  const server = await new Promise((resolve) => {
    const s = app.listen(config.port, () => resolve(s))
  })
  logger.info('service_started', { port: server.address().port, catalog_url: config.catalogUrl })

  return {
    app,
    server,
    port: server.address().port,
    rabbitReady,
    outbox,
    catalog,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections() // putus koneksi keep-alive agar shutdown cepat
      await closed
      await outbox.stop()
      catalog.shutdown()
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
