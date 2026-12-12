'use strict'
const path = require('node:path')
const { createServiceApp, todayWib } = require('@agentris/shared')

const SPEC_PATH = path.resolve(__dirname, '../../../contracts/report-service.openapi.yaml')

function createApp({ repo, pool, rabbit, getDlqDepth, logger, metrics, jwtSecret }) {
  return createServiceApp({
    service: 'report-service',
    specPath: SPEC_PATH,
    jwtSecret,
    logger,
    metrics,
    readiness: async () => {
      await pool.query('SELECT 1')
      return {
        ok: true,
        checks: { database: 'up', rabbitmq: rabbit.isConnected() ? 'up' : 'down', dlqDepth: getDlqDepth() },
      }
    },
    registerRoutes(app) {
      app.get('/reports/daily', async (req, res, next) => {
        try {
          res.json(await repo.getDailyReport(req.query.tanggal || todayWib()))
        } catch (err) {
          next(err)
        }
      })
    },
  })
}

module.exports = { createApp }
