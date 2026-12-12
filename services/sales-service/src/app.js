'use strict'
const path = require('node:path')
const bcrypt = require('bcryptjs')
const { rateLimit } = require('express-rate-limit')
const { createServiceApp, signAccessToken, unauthorized, notFound, todayWib } = require('@agentris/shared')
const { buildSaleLines, mergeItems } = require('./pricing')

const SPEC_PATH = path.resolve(__dirname, '../../../contracts/sales-service.openapi.yaml')
// Hash dummy agar waktu respons login sama walau email tidak terdaftar (cegah user enumeration).
const DUMMY_HASH = bcrypt.hashSync('dummy-password-untuk-timing', 10)

function createApp({ repo, catalog, outbox, pool, rabbit, logger, metrics, config }) {
  const salesCounter = metrics.counter('sales_recorded_total', 'Nota penjualan tersimpan', ['nama_pembeli', 'sumber_harga'])
  const revenueCounter = metrics.counter('sales_revenue_rupiah_total', 'Akumulasi pemasukan (Rupiah)', ['nama_pembeli'])
  const loginCounter = metrics.counter('auth_login_total', 'Percobaan login', ['result'])

  const loginLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: config.loginRateLimitMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => {
      loginCounter.inc({ result: 'rate_limited' })
      res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: 'Terlalu banyak percobaan login, coba lagi 1 menit lagi' } })
    },
  })

  return createServiceApp({
    service: 'sales-service',
    specPath: SPEC_PATH,
    jwtSecret: config.jwtSecret,
    publicPaths: ['/auth/login'],
    logger,
    metrics,
    beforeAuth(app) {
      app.use('/auth/login', loginLimiter)
    },
    readiness: async () => {
      await pool.query('SELECT 1')
      const rabbitUp = rabbit.isConnected()
      return {
        ok: true, // tetap melayani walau broker mati: event menunggu di outbox
        checks: { database: 'up', rabbitmq: rabbitUp ? 'up' : 'down', catalogCircuitBreaker: catalog.state() },
      }
    },
    registerRoutes(app) {
      app.post('/auth/login', async (req, res, next) => {
        try {
          const { email, password } = req.body
          const user = await repo.findUserByEmail(email)
          const valid = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH)
          if (!user || !valid) {
            loginCounter.inc({ result: 'failed' })
            logger.warn('login_failed', { email_domain: email.split('@')[1] })
            throw unauthorized('Email atau password salah')
          }
          loginCounter.inc({ result: 'success' })
          const accessToken = signAccessToken(user, { secret: config.jwtSecret, expiresInSeconds: config.jwtExpiresInSeconds })
          logger.info('login_success', { user_id: user.id, role: user.role })
          res.json({
            accessToken,
            tokenType: 'Bearer',
            expiresIn: config.jwtExpiresInSeconds,
            user: { id: user.id, nama: user.nama, role: user.role },
          })
        } catch (err) {
          next(err)
        }
      })

      app.post('/sales', async (req, res, next) => {
        try {
          const { tanggal = todayWib(), namaPembeli = 'Umum', items } = req.body
          const ids = mergeItems(items).map((i) => i.idMenu)
          // Panggilan sinkron ke catalog-service (circuit breaker + retry + fallback cache).
          const { source, menus } = await catalog.getMenus(ids, req.authorizationHeader)
          const { lines, totalTransaksi } = buildSaleLines(items, menus)
          const { sale, eventId } = await repo.createSale({
            userId: req.user.id,
            tanggal,
            namaPembeli,
            sumberHarga: source,
            lines,
            totalTransaksi,
          })
          salesCounter.inc({ nama_pembeli: namaPembeli, sumber_harga: source })
          revenueCounter.inc({ nama_pembeli: namaPembeli }, totalTransaksi)
          logger.info('sale_recorded', {
            id_transaksi: sale.idTransaksi,
            total: totalTransaksi,
            sumber_harga: source,
            event_id: eventId,
          })
          outbox.flush().catch(() => {})
          if (source === 'cache') res.set('X-Degraded', 'catalog-cache')
          res.status(201).json(sale)
        } catch (err) {
          next(err)
        }
      })

      app.get('/sales', async (req, res, next) => {
        try {
          const data = await repo.listSales({ tanggal: req.query.tanggal, limit: req.query.limit || 20 })
          res.json({ data })
        } catch (err) {
          next(err)
        }
      })

      app.get('/sales/:idTransaksi', async (req, res, next) => {
        try {
          const sale = await repo.getSale(req.params.idTransaksi)
          if (!sale) throw notFound(`Nota ${req.params.idTransaksi} tidak ditemukan`)
          res.json(sale)
        } catch (err) {
          next(err)
        }
      })
    },
  })
}

module.exports = { createApp }
