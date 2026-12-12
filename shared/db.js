'use strict'
const { Pool, types } = require('pg')

// Kolom DATE dikembalikan sebagai string 'YYYY-MM-DD' (tanpa konversi zona waktu).
types.setTypeParser(1082, (value) => value)
// BIGINT (hasil SUM/COUNT) -> number; aman karena nilai rupiah warung jauh di bawah 2^53.
types.setTypeParser(20, (value) => Number(value))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createPool(connectionString, { max = 10 } = {}) {
  return new Pool({ connectionString, max, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 })
}

async function waitForDatabase(pool, logger, { attempts = 30, delayMs = 1000 } = {}) {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      await pool.query('SELECT 1')
      return
    } catch (err) {
      logger.warn('database_not_ready', { attempt: i, error: err.message })
      await sleep(delayMs)
    }
  }
  throw new Error('Database tidak bisa dihubungi')
}

async function withTransaction(pool, fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

// Tanggal hari ini menurut WIB (UTC+7), format YYYY-MM-DD.
function todayWib() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10)
}

module.exports = { createPool, waitForDatabase, withTransaction, todayWib, sleep }
