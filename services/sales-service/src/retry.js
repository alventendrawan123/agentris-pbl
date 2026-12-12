'use strict'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Retry dengan exponential backoff + jitter. Hanya untuk error yang layak diulang
// (shouldRetry), mis. timeout / koneksi ditolak / 5xx — bukan 4xx.
async function withRetry(fn, { retries = 2, baseDelayMs = 100, shouldRetry = () => true, onRetry } = {}) {
  let attempt = 0
  for (;;) {
    try {
      return await fn(attempt)
    } catch (err) {
      if (attempt >= retries || !shouldRetry(err)) throw err
      attempt += 1
      const delay = baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * baseDelayMs)
      onRetry?.(err, attempt, delay)
      await sleep(delay)
    }
  }
}

module.exports = { withRetry }
