'use strict'
// Lingkungan integration test: Postgres & RabbitMQ SUNGGUHAN (bukan mock).
// - CI (GitHub Actions): diisi env TEST_* dari service container.
// - Lokal: default dari .env + port yang dibuka docker-compose (55432, 5672, 15672).
const fs = require('node:fs')
const path = require('node:path')
const { Client } = require('pg')

function readDotEnv() {
  const file = path.resolve(__dirname, '../../.env')
  const out = {}
  if (!fs.existsSync(file)) return out
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m) out[m[1]] = m[2]
  }
  return out
}

const dot = readDotEnv()
const PG_USER = process.env.TEST_PG_USER || dot.POSTGRES_USER || 'agentris'
const PG_PASS = process.env.TEST_PG_PASSWORD || dot.POSTGRES_PASSWORD || 'agentris'
const PG_HOSTPORT = process.env.TEST_PG_HOSTPORT || 'localhost:55432'
const MQ_USER = process.env.TEST_RABBIT_USER || dot.RABBITMQ_USER || 'agentris'
const MQ_PASS = process.env.TEST_RABBIT_PASSWORD || dot.RABBITMQ_PASSWORD || 'agentris'
const MQ_HOSTPORT = process.env.TEST_RABBIT_HOSTPORT || 'localhost:5672'
const MQ_MGMT = process.env.TEST_RABBIT_MGMT_URL || 'http://localhost:15672'
const VHOST = 'agentris_it'

const pgUrl = (db) => `postgres://${encodeURIComponent(PG_USER)}:${encodeURIComponent(PG_PASS)}@${PG_HOSTPORT}/${db}`
const amqpUrl = `amqp://${encodeURIComponent(MQ_USER)}:${encodeURIComponent(MQ_PASS)}@${MQ_HOSTPORT}/${VHOST}`
const mgmtAuth = `Basic ${Buffer.from(`${MQ_USER}:${MQ_PASS}`).toString('base64')}`

async function recreateDatabases(names) {
  const admin = new Client({ connectionString: pgUrl('postgres') })
  await admin.connect()
  try {
    for (const name of names) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await admin.query(`CREATE DATABASE ${name}`)
    }
  } finally {
    await admin.end()
  }
}

async function recreateVhost() {
  const headers = { Authorization: mgmtAuth, 'Content-Type': 'application/json' }
  await fetch(`${MQ_MGMT}/api/vhosts/${VHOST}`, { method: 'DELETE', headers })
  const created = await fetch(`${MQ_MGMT}/api/vhosts/${VHOST}`, { method: 'PUT', headers })
  if (!created.ok) throw new Error(`Gagal membuat vhost: ${created.status}`)
  const perm = await fetch(`${MQ_MGMT}/api/permissions/${VHOST}/${encodeURIComponent(MQ_USER)}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ configure: '.*', write: '.*', read: '.*' }),
  })
  if (!perm.ok) throw new Error(`Gagal set permission vhost: ${perm.status}`)
}

async function waitUntil(fn, { timeoutMs = 15000, intervalMs = 200 } = {}) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    last = await fn()
    if (last) return last
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error('waitUntil: kondisi tidak terpenuhi sebelum timeout')
}

module.exports = { pgUrl, amqpUrl, recreateDatabases, recreateVhost, waitUntil }
