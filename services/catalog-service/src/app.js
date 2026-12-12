'use strict'
const path = require('node:path')
const { createServiceApp, requireRole, notFound } = require('@agentris/shared')

const SPEC_PATH = path.resolve(__dirname, '../../../contracts/catalog-service.openapi.yaml')

// Validator OpenAPI sudah mengubah `ids=M001,M012` (style form, explode false) menjadi array.
function parseIds(raw) {
  if (!raw) return undefined
  const list = Array.isArray(raw) ? raw : String(raw).split(',')
  return [...new Set(list.map((id) => id.trim()).filter(Boolean))]
}

function createApp({ repo, pool, logger, metrics, jwtSecret }) {
  return createServiceApp({
    service: 'catalog-service',
    specPath: SPEC_PATH,
    jwtSecret,
    logger,
    metrics,
    readiness: async () => {
      await pool.query('SELECT 1')
      return { ok: true, checks: { database: 'up' } }
    },
    registerRoutes(app) {
      app.get('/menus', async (req, res, next) => {
        try {
          const data = await repo.list({
            ids: parseIds(req.query.ids),
            kategori: req.query.kategori,
            aktif: req.query.aktif,
          })
          res.json({ data })
        } catch (err) {
          next(err)
        }
      })

      app.get('/menus/:idMenu', async (req, res, next) => {
        try {
          const menu = await repo.get(req.params.idMenu)
          if (!menu) throw notFound(`Menu ${req.params.idMenu} tidak ditemukan`)
          res.json(menu)
        } catch (err) {
          next(err)
        }
      })

      app.post('/menus', requireRole('owner'), async (req, res, next) => {
        try {
          const menu = await repo.create(req.body)
          logger.info('menu_created', { id_menu: menu.idMenu, harga: menu.harga })
          res.status(201).json(menu)
        } catch (err) {
          next(err)
        }
      })

      app.patch('/menus/:idMenu', requireRole('owner'), async (req, res, next) => {
        try {
          const menu = await repo.update(req.params.idMenu, req.body)
          if (!menu) throw notFound(`Menu ${req.params.idMenu} tidak ditemukan`)
          logger.info('menu_updated', { id_menu: menu.idMenu, changes: Object.keys(req.body) })
          res.json(menu)
        } catch (err) {
          next(err)
        }
      })
    },
  })
}

module.exports = { createApp, parseIds }
