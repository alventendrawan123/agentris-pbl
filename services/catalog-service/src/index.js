'use strict'
const { createLogger, createMetrics, createPool, waitForDatabase } = require('@agentris/shared')
const { migrate, seed, createMenuRepository } = require('./repository')
const { createApp } = require('./app')

function loadConfig(overrides = {}) {
  return {
    port: Number(process.env.PORT || 3001),
    databaseUrl: process.env.DATABASE_URL,
    jwtSecret: process.env.JWT_SECRET,
    ...overrides,
  }
}

async function start(overrides = {}) {
  const config = loadConfig(overrides)
  const logger = createLogger('catalog-service')
  const metrics = createMetrics('catalog-service', { collectDefaults: process.env.NODE_ENV !== 'test' })
  const pool = createPool(config.databaseUrl)
  await waitForDatabase(pool, logger)
  await migrate(pool)
  const seeded = await seed(pool)
  if (seeded) logger.info('menus_seeded', { count: seeded })

  const repo = createMenuRepository(pool)
  const app = createApp({ repo, pool, logger, metrics, jwtSecret: config.jwtSecret })
  const server = await new Promise((resolve) => {
    const s = app.listen(config.port, () => resolve(s))
  })
  logger.info('service_started', { port: server.address().port })

  return {
    app,
    server,
    port: server.address().port,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections() // putus koneksi keep-alive agar shutdown cepat
      await closed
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

module.exports = { start }
