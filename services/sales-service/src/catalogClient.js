'use strict'
// Panggilan SINKRON sales-service -> catalog-service.
// Lapisan resilience:  Circuit Breaker (opossum)  ->  Retry + backoff  ->  HTTP (timeout per percobaan)
// Fallback saat breaker terbuka / semua percobaan gagal: harga dari cache lokal (menu_cache).
const CircuitBreaker = require('opossum')
const { HttpError } = require('@agentris/shared')
const { withRetry } = require('./retry')

const STATE_VALUE = { closed: 0, halfOpen: 1, open: 2 }

// Error yang layak di-retry: tidak ada respons (timeout/ECONNREFUSED) atau 5xx.
const isTransient = (err) => !err.response || err.response.status >= 500

function createCatalogClient({ http, baseUrl, cache, logger, metrics, options = {} }) {
  const {
    requestTimeoutMs = 800,
    retries = 2,
    retryBaseDelayMs = 100,
    breakerTimeoutMs = 3000,
    errorThresholdPercentage = 50,
    volumeThreshold = 3,
    resetTimeoutMs = 10000,
    rollingCountTimeoutMs = 10000,
  } = options

  const calls = metrics?.counter('catalog_client_calls_total', 'Hasil panggilan ke catalog-service', ['result'])
  const breakerState = metrics?.gauge('catalog_circuit_breaker_state', 'State circuit breaker: 0=closed 1=half_open 2=open')
  const retryCounter = metrics?.counter('catalog_client_retries_total', 'Jumlah retry panggilan ke catalog-service')
  breakerState?.set(STATE_VALUE.closed)

  async function fetchFromCatalog(ids, authorizationHeader) {
    const response = await withRetry(
      () =>
        http.get(`${baseUrl}/menus`, {
          params: { ids: ids.join(',') },
          headers: { Authorization: authorizationHeader },
          timeout: requestTimeoutMs,
        }),
      {
        retries,
        baseDelayMs: retryBaseDelayMs,
        shouldRetry: isTransient,
        onRetry: (err, attempt, delay) => {
          retryCounter?.inc()
          logger.warn('catalog_retry', { attempt, delay_ms: delay, error: err.code || err.message })
        },
      },
    )
    const menus = response.data.data
    await cache.upsertMenus(menus).catch((err) => logger.warn('menu_cache_write_failed', { error: err.message }))
    return { source: 'catalog', menus }
  }

  const breaker = new CircuitBreaker(fetchFromCatalog, {
    timeout: breakerTimeoutMs,
    errorThresholdPercentage,
    volumeThreshold,
    resetTimeout: resetTimeoutMs,
    rollingCountTimeout: rollingCountTimeoutMs,
    // 4xx (mis. token tidak valid) bukan tanda catalog sakit -> tidak dihitung kegagalan.
    errorFilter: (err) => Boolean(err.response && err.response.status < 500),
  })

  breaker.fallback(async (ids, _authorizationHeader, err) => {
    const cached = await cache.getMenus(ids)
    if (cached.length !== ids.length) {
      throw new HttpError(
        503,
        'CATALOG_UNAVAILABLE',
        'Catalog-service tidak tersedia dan harga sebagian menu belum ada di cache. Coba lagi sebentar.',
      )
    }
    logger.warn('catalog_fallback_cache', { ids, reason: err?.code || err?.message || 'circuit_open' })
    return { source: 'cache', menus: cached }
  })

  breaker.on('success', () => calls?.inc({ result: 'success' }))
  breaker.on('failure', () => calls?.inc({ result: 'failure' }))
  breaker.on('timeout', () => calls?.inc({ result: 'timeout' }))
  breaker.on('reject', () => calls?.inc({ result: 'short_circuit' }))
  breaker.on('fallback', () => calls?.inc({ result: 'fallback' }))
  breaker.on('open', () => {
    breakerState?.set(STATE_VALUE.open)
    logger.error('circuit_breaker_open', { target: 'catalog-service', reset_timeout_ms: resetTimeoutMs })
  })
  breaker.on('halfOpen', () => {
    breakerState?.set(STATE_VALUE.halfOpen)
    logger.warn('circuit_breaker_half_open', { target: 'catalog-service' })
  })
  breaker.on('close', () => {
    breakerState?.set(STATE_VALUE.closed)
    logger.info('circuit_breaker_closed', { target: 'catalog-service' })
  })

  return {
    async getMenus(ids, authorizationHeader) {
      try {
        return await breaker.fire(ids, authorizationHeader)
      } catch (err) {
        // 4xx dari catalog yang lolos errorFilter diteruskan apa adanya.
        if (err.response) {
          throw new HttpError(502, 'CATALOG_ERROR', `Catalog-service membalas ${err.response.status}`)
        }
        throw err
      }
    },
    state() {
      if (breaker.opened) return 'open'
      if (breaker.halfOpen) return 'half_open'
      return 'closed'
    },
    shutdown: () => breaker.shutdown(),
  }
}

module.exports = { createCatalogClient, isTransient }
