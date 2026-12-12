'use strict'
// Demo resilience untuk laporan & video. Jalankan saat stack `docker compose up` aktif.
//   node scripts/demo-resilience.js circuit-breaker   # matikan catalog -> fallback cache -> breaker OPEN -> pulih
//   node scripts/demo-resilience.js dlq               # pesan rusak -> retry 3x -> dead-letter queue
//   node scripts/demo-resilience.js idempotency       # event sama dikirim 2x -> laporan dihitung sekali
const { execSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

for (const line of fs.readFileSync(path.resolve(__dirname, '../.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
}

const BASE = process.env.BASE_URL || 'http://localhost:8080'
const RABBIT_API = process.env.RABBIT_API || 'http://localhost:15672/api'
const rabbitAuth = `Basic ${Buffer.from(`${process.env.RABBITMQ_USER}:${process.env.RABBITMQ_PASSWORD}`).toString('base64')}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
const compose = (args) => execSync(`docker compose ${args}`, { cwd: path.resolve(__dirname, '..'), stdio: 'pipe' }).toString()
const step = (msg) => console.log(`\n=== ${msg}`)

async function api(method, url, { token, body } = {}) {
  const started = Date.now()
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, body: json, ms: Date.now() - started, degraded: res.headers.get('x-degraded') }
}

async function login() {
  const r = await api('POST', '/api/auth/login', { body: { email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD } })
  if (r.status !== 200) throw new Error(`login gagal: ${JSON.stringify(r.body)}`)
  return r.body.accessToken
}

const breakerState = async () => (await api('GET', '/health/sales')).body.checks?.catalogCircuitBreaker

async function sale(token, items, label) {
  const r = await api('POST', '/api/sales', { token, body: { namaPembeli: 'Umum', items } })
  const info = r.status === 201
    ? `${r.body.idTransaksi} total=${r.body.totalTransaksi} sumberHarga=${r.body.sumberHarga}${r.degraded ? ` X-Degraded=${r.degraded}` : ''}`
    : `${r.body.error?.code}: ${r.body.error?.message}`
  console.log(`${label.padEnd(28)} -> HTTP ${r.status} (${String(r.ms).padStart(4)} ms) ${info} | breaker=${await breakerState()}`)
  return r
}

async function circuitBreaker() {
  const token = await login()
  const items = [{ idMenu: 'M003', jumlah: 1 }, { idMenu: 'M013', jumlah: 1 }]

  step('1) Normal: catalog hidup, harga diambil sinkron dari catalog-service (cache ikut diperbarui)')
  await sale(token, items, 'penjualan normal')

  // Menu baru yang belum pernah terjual = belum pernah masuk menu_cache sales-service.
  const created = await api('POST', '/api/catalog/menus', {
    token,
    body: { namaMenu: `Es jeruk demo ${new Date().toISOString().slice(11, 19)}`, kategori: 'Minuman', harga: 6000 },
  })
  if (created.status !== 201) throw new Error(`gagal membuat menu demo: ${JSON.stringify(created.body)}`)
  const newMenuId = created.body.idMenu
  console.log(`owner menambah menu baru      -> ${newMenuId} "${created.body.namaMenu}" (belum pernah terjual, belum ada di cache)`)

  step('2) Matikan catalog-service  (docker compose stop catalog-service)')
  compose('stop catalog-service')

  step('3) Catat penjualan saat catalog mati: retry gagal -> breaker OPEN -> fallback cache harga terakhir')
  for (let i = 1; i <= 5; i += 1) await sale(token, items, `penjualan #${i} (catalog mati)`)

  step('4) Menu yang belum pernah di-cache tidak bisa diberi harga -> 503 (fail fast, bukan hang)')
  await sale(token, [{ idMenu: newMenuId, jumlah: 1 }], `menu baru ${newMenuId} (tanpa cache)`)

  step('5) Hidupkan lagi catalog-service, tunggu resetTimeout breaker (10 dtk) -> HALF-OPEN -> CLOSED')
  compose('start catalog-service')
  for (let i = 0; i < 30; i += 1) {
    if ((await api('GET', '/health/catalog')).status === 200) break
    await sleep(1000)
  }
  await sleep(11000)
  await sale(token, items, 'penjualan setelah pulih')
  await sale(token, items, 'penjualan berikutnya')
}

async function publishRaw(payload, messageId) {
  const res = await fetch(`${RABBIT_API}/exchanges/%2F/agentris.events/publish`, {
    method: 'POST',
    headers: { Authorization: rabbitAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      properties: { message_id: messageId, content_type: 'application/json', delivery_mode: 2, headers: {} },
      routing_key: 'sale.recorded',
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      payload_encoding: 'string',
    }),
  })
  return res.json()
}

async function queueDepth(name) {
  const res = await fetch(`${RABBIT_API}/queues/%2F/${encodeURIComponent(name)}`, { headers: { Authorization: rabbitAuth } })
  return (await res.json()).messages ?? 0
}

async function dlq() {
  const before = await queueDepth('report.sale-recorded.dlq')
  step(`1) DLQ sebelum: ${before} pesan. Kirim event RUSAK (tidak sesuai JSON Schema) ke exchange agentris.events`)
  const id = `poison-${Date.now()}`
  console.log(await publishRaw({ eventType: 'sale.recorded', data: { totalTransaksi: -5 } }, id))

  step('2) report-service mencoba 1 + 3 retry (jeda 3 dtk via retry queue ber-TTL) lalu dead-letter')
  for (let t = 0; t < 30; t += 1) {
    const depth = await queueDepth('report.sale-recorded.dlq')
    process.stdout.write(`   t=${t}s retry-queue=${await queueDepth('report.sale-recorded.retry')} dlq=${depth}\n`)
    if (depth > before) break
    await sleep(1000)
  }
  step('3) Jejak di log report-service')
  console.log(compose('logs report-service --since 1m').split('\n').filter((l) => l.includes(id) || l.includes('dead_lettered')).slice(-6).map((l) => l.slice(0, 260)).join('\n'))
  console.log(`\nDLQ sesudah: ${await queueDepth('report.sale-recorded.dlq')} pesan (lihat juga RabbitMQ UI http://localhost:15672 -> Queues)`)
}

async function idempotency() {
  const token = await login()
  const tanggal = today()
  const before = (await api('GET', `/api/reports/daily?tanggal=${tanggal}`, { token })).body
  const event = {
    eventId: crypto.randomUUID(),
    eventType: 'sale.recorded',
    eventVersion: 1,
    occurredAt: new Date().toISOString(),
    data: {
      idTransaksi: 'PJ-999999',
      tanggal,
      namaPembeli: 'ShopeeFood',
      totalTransaksi: 17000,
      sumberHarga: 'catalog',
      items: [{ idMenu: 'M006', namaMenu: 'Soto daging bungkus + nasi', jumlah: 1, hargaSatuan: 17000, subtotal: 17000 }],
    },
  }
  step(`Kirim event yang SAMA dua kali (eventId ${event.eventId}) — simulasi redelivery at-least-once`)
  await publishRaw(event, event.eventId)
  await publishRaw(event, event.eventId)
  await sleep(2000)
  const after = (await api('GET', `/api/reports/daily?tanggal=${tanggal}`, { token })).body
  console.log(`totalPemasukan ${before.totalPemasukan} -> ${after.totalPemasukan} (selisih ${after.totalPemasukan - before.totalPemasukan}, harusnya 17000 bukan 34000)`)
  console.log(`jumlahTransaksi ${before.jumlahTransaksi} -> ${after.jumlahTransaksi}`)
  console.log(compose('logs report-service --since 30s').split('\n').filter((l) => l.includes(event.eventId)).map((l) => l.slice(0, 220)).join('\n'))
}

const demos = { 'circuit-breaker': circuitBreaker, dlq, idempotency }
const name = process.argv[2]
if (!demos[name]) {
  console.log('Pakai: node scripts/demo-resilience.js <circuit-breaker|dlq|idempotency>')
  process.exit(1)
}
demos[name]().catch((err) => {
  console.error(err)
  process.exit(1)
})
