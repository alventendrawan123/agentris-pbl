'use strict'
// Kerangka Express yang sama untuk semua service:
// helmet -> body limit -> request id + access log + metrics -> /health /metrics /openapi.yaml
// -> JWT -> validasi request (dan opsional response) terhadap kontrak OpenAPI -> routes -> error handler.
const crypto = require('node:crypto')
const express = require('express')
const helmet = require('helmet')
const OpenApiValidator = require('express-openapi-validator')
const { authenticate } = require('./auth')

const SILENT_PATHS = new Set(['/health', '/metrics'])

function routeLabel(req) {
  if (req.route?.path) return `${req.baseUrl || ''}${req.route.path}`
  return req.openapi?.openApiRoute || 'unmatched'
}

function createServiceApp({
  service,
  specPath,
  jwtSecret,
  publicPaths = [],
  logger,
  metrics,
  readiness = async () => ({ ok: true }),
  validateResponses = process.env.VALIDATE_RESPONSES === 'true',
  registerRoutes,
  beforeAuth,
}) {
  const app = express()
  app.disable('x-powered-by')
  // Di belakang Nginx: percayai X-Forwarded-For dari jaringan privat (Docker).
  app.set('trust proxy', 'uniquelocal')
  app.use(helmet())
  app.use(express.json({ limit: '100kb' }))

  app.use((req, res, next) => {
    const requestId = req.get('x-request-id') || crypto.randomUUID()
    res.set('x-request-id', requestId)
    const start = process.hrtime.bigint()
    res.on('finish', () => {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9
      const route = routeLabel(req)
      metrics.httpDuration.observe(
        { method: req.method, route, status_code: String(res.statusCode) },
        seconds,
      )
      if (!SILENT_PATHS.has(req.path)) {
        const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'
        logger[level]('http_request', {
          method: req.method,
          route,
          path: req.originalUrl,
          status: res.statusCode,
          duration_ms: Math.round(seconds * 1000),
          request_id: requestId,
          user_id: req.user?.id,
        })
      }
    })
    next()
  })

  app.get('/health', async (req, res) => {
    let result
    try {
      result = await readiness()
    } catch (err) {
      result = { ok: false, error: err.message }
    }
    res.status(result.ok ? 200 : 503).json({ status: result.ok ? 'ok' : 'down', service, ...result })
  })

  app.get('/metrics', async (req, res) => {
    res.set('Content-Type', metrics.registry.contentType)
    res.send(await metrics.registry.metrics())
  })

  app.get('/openapi.yaml', (req, res) => res.type('text/yaml').sendFile(specPath))

  if (beforeAuth) beforeAuth(app)
  app.use(authenticate({ secret: jwtSecret, publicPaths }))

  app.use(
    OpenApiValidator.middleware({
      apiSpec: specPath,
      validateRequests: { allowUnknownQueryParameters: false },
      validateResponses,
      validateSecurity: false, // JWT sudah diverifikasi middleware authenticate di atas
    }),
  )

  registerRoutes(app)

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = err.status || err.statusCode || 500
    let code = err.code
    let message = err.message
    let details = err.details

    if (err.type === 'entity.parse.failed') {
      status = 400
      code = 'INVALID_JSON'
      message = 'Body bukan JSON yang valid'
    } else if (err.type === 'entity.too.large') {
      status = 413
      code = 'PAYLOAD_TOO_LARGE'
    } else if (Array.isArray(err.errors) && !code) {
      // Error dari express-openapi-validator (request tidak sesuai kontrak).
      code = { 400: 'VALIDATION_ERROR', 404: 'NOT_FOUND', 405: 'METHOD_NOT_ALLOWED', 415: 'UNSUPPORTED_MEDIA_TYPE' }[status] || 'CONTRACT_ERROR'
      details = err.errors.map((e) => ({ path: e.path, message: e.message }))
    }

    if (status >= 500) {
      logger.error('unhandled_error', { error: err, path: req.originalUrl })
      if (!err.code) message = 'Terjadi kesalahan pada server'
    }
    const body = { error: { code: code || 'INTERNAL_ERROR', message } }
    if (details) body.error.details = details
    res.status(status).json(body)
  })

  return app
}

module.exports = { createServiceApp }
