'use strict'
// Integration test INTERAKSI ANTAR-SERVICE: catalog + sales + report dijalankan nyata
// (HTTP sungguhan, Postgres & RabbitMQ sungguhan). Respons divalidasi terhadap OpenAPI.
const crypto = require('node:crypto')
const amqp = require('amqplib')
const request = require('supertest')
const { pgUrl, amqpUrl, recreateDatabases, recreateVhost, waitUntil } = require('./helpers')
const catalogService = require('../../services/catalog-service/src/index')
const salesService = require('../../services/sales-service/src/index')
const reportService = require('../../services/report-service/src/index')

const JWT_SECRET = crypto.randomBytes(32).toString('hex')
const OWNER = { email: 'owner.it@agentris.id', password: 'OwnerIntegrasi123' }
const KASIR = { email: 'kasir.it@agentris.id', password: 'KasirIntegrasi123' }
const TODAY = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
// Tanggal khusus untuk test idempotensi: terisolasi dari nota test lain yang event-nya
// mungkin masih diproses asinkron (race yang muncul di runner CI yang lebih lambat).
const IDEMPOTENCY_DATE = '2026-01-15'

// testTimeout di level project jest.config diabaikan Jest, jadi diset di sini.
jest.setTimeout(60000)

let catalog
let sales
let report
let catalogPort
let ownerToken
let kasirToken
let mq

const S = () => request(`http://127.0.0.1:${sales.port}`)
const C = () => request(`http://127.0.0.1:${catalogPort}`)
const R = () => request(`http://127.0.0.1:${report.port}`)
const auth = (t) => ({ Authorization: `Bearer ${t}` })

const startCatalog = (port = 0) => catalogService.start({ port, databaseUrl: pgUrl('catalog_it'), jwtSecret: JWT_SECRET })

async function dailyReport(tanggal = TODAY) {
  const res = await R().get(`/reports/daily?tanggal=${tanggal}`).set(auth(ownerToken))
  expect(res.status).toBe(200)
  return res.body
}

beforeAll(async () => {
  await recreateDatabases(['catalog_it', 'sales_it', 'report_it'])
  await recreateVhost()

  catalog = await startCatalog()
  catalogPort = catalog.port
  report = await reportService.start({
    port: 0,
    databaseUrl: pgUrl('report_it'),
    amqpUrl,
    jwtSecret: JWT_SECRET,
    maxRetries: 2,
    retryDelayMs: 300,
    dlqPollMs: 200,
  })
  sales = await salesService.start({
    port: 0,
    databaseUrl: pgUrl('sales_it'),
    amqpUrl,
    catalogUrl: `http://127.0.0.1:${catalogPort}`,
    jwtSecret: JWT_SECRET,
    loginRateLimitMax: 1000,
    outboxIntervalMs: 200,
    users: [
      { id: 'U001', nama: 'Owner IT', role: 'owner', ...OWNER },
      { id: 'U002', nama: 'Kasir IT', role: 'kasir', ...KASIR },
    ],
    breaker: { requestTimeoutMs: 300, retries: 1, resetTimeoutMs: 1500, errorThresholdPercentage: 50, volumeThreshold: 2 },
  })
  await sales.rabbitReady

  mq = await amqp.connect(amqpUrl)
})

afterAll(async () => {
  await mq?.close().catch(() => {})
  await sales?.close().catch(() => {})
  await report?.close().catch(() => {})
  await catalog?.close().catch(() => {})
})

describe('Autentikasi JWT lintas service', () => {
  test('login di sales-service menghasilkan JWT', async () => {
    const res = await S().post('/auth/login').send(OWNER)
    expect(res.status).toBe(200)
    expect(res.body.tokenType).toBe('Bearer')
    ownerToken = res.body.accessToken
    kasirToken = (await S().post('/auth/login').send(KASIR)).body.accessToken
  })

  test('token yang sama diterima catalog-service & report-service', async () => {
    expect((await C().get('/menus').set(auth(kasirToken))).status).toBe(200)
    expect((await R().get('/reports/daily').set(auth(kasirToken))).status).toBe(200)
  })

  test('tanpa token semua service menolak 401', async () => {
    expect((await C().get('/menus')).status).toBe(401)
    expect((await S().get('/sales')).status).toBe(401)
    expect((await R().get('/reports/daily')).status).toBe(401)
  })
})

describe('Alur sinkron sales -> catalog dan asinkron sales -> RabbitMQ -> report', () => {
  test('POST /sales memakai harga TERKINI dari catalog dan laporan ikut ter-update', async () => {
    const before = await dailyReport()
    // Owner menaikkan harga Soto ayam di catalog; sales harus langsung memakai harga baru.
    const patched = await C().patch('/menus/M001').set(auth(ownerToken)).send({ harga: 11000 })
    expect(patched.status).toBe(200)

    const res = await S()
      .post('/sales')
      .set(auth(kasirToken))
      .send({ namaPembeli: 'GoFood', items: [{ idMenu: 'M001', jumlah: 2 }, { idMenu: 'M012', jumlah: 1 }, { idMenu: 'M001', jumlah: 1 }] })
    expect(res.status).toBe(201)
    expect(res.body.sumberHarga).toBe('catalog')
    expect(res.body.items).toEqual([
      { idMenu: 'M001', namaMenu: 'Soto ayam', jumlah: 3, hargaSatuan: 11000, subtotal: 33000 },
      { idMenu: 'M012', namaMenu: 'Teh es', jumlah: 1, hargaSatuan: 3000, subtotal: 3000 },
    ])
    expect(res.body.totalTransaksi).toBe(36000)

    const after = await waitUntil(async () => {
      const r = await dailyReport()
      return r.jumlahTransaksi === before.jumlahTransaksi + 1 ? r : null
    })
    expect(after.totalPemasukan).toBe(before.totalPemasukan + 36000)
    expect(after.perKanal).toEqual(expect.arrayContaining([expect.objectContaining({ namaPembeli: 'GoFood' })]))
    expect(after.menuTerlaris[0]).toMatchObject({ idMenu: 'M001', jumlahTerjual: 3, pendapatan: 33000 })
  })

  test('menu nonaktif di catalog ditolak sales-service (422)', async () => {
    await C().patch('/menus/M016').set(auth(ownerToken)).send({ aktif: false })
    const res = await S().post('/sales').set(auth(kasirToken)).send({ items: [{ idMenu: 'M016', jumlah: 1 }] })
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('MENU_INACTIVE')
  })
})

describe('Resilience: catalog-service mati', () => {
  test('fallback cache saat catalog mati, breaker OPEN, lalu pulih', async () => {
    // Pastikan harga M003 & M013 sudah ada di cache.
    expect((await S().post('/sales').set(auth(kasirToken)).send({ items: [{ idMenu: 'M003', jumlah: 1 }, { idMenu: 'M013', jumlah: 1 }] })).status).toBe(201)

    await catalog.close()

    const degraded = await S().post('/sales').set(auth(kasirToken)).send({ items: [{ idMenu: 'M003', jumlah: 1 }, { idMenu: 'M013', jumlah: 1 }] })
    expect(degraded.status).toBe(201)
    expect(degraded.body.sumberHarga).toBe('cache')
    expect(degraded.headers['x-degraded']).toBe('catalog-cache')

    // Breaker membuka setelah rasio gagal di jendela 10 dtk > 50% (jendela masih berisi
    // panggilan sukses dari test sebelumnya, jadi butuh beberapa kegagalan lagi).
    let state = 'closed'
    for (let i = 0; i < 10 && state !== 'open'; i += 1) {
      const r = await S().post('/sales').set(auth(kasirToken)).send({ items: [{ idMenu: 'M003', jumlah: 1 }] })
      expect(r.status).toBe(201)
      expect(r.body.sumberHarga).toBe('cache')
      state = (await S().get('/health')).body.checks.catalogCircuitBreaker
    }
    expect(state).toBe('open')

    const t0 = Date.now()
    const uncached = await S().post('/sales').set(auth(kasirToken)).send({ items: [{ idMenu: 'M023', jumlah: 1 }] })
    expect(uncached.status).toBe(503)
    expect(uncached.body.error.code).toBe('CATALOG_UNAVAILABLE')
    expect(Date.now() - t0).toBeLessThan(250) // fail fast: breaker OPEN tidak menunggu timeout

    catalog = await startCatalog(catalogPort)
    await new Promise((r) => setTimeout(r, 1700)) // > resetTimeout -> half-open
    const recovered = await S().post('/sales').set(auth(kasirToken)).send({ items: [{ idMenu: 'M023', jumlah: 1 }] })
    expect(recovered.status).toBe(201)
    expect(recovered.body.sumberHarga).toBe('catalog')
    expect((await S().get('/health')).body.checks.catalogCircuitBreaker).toBe('closed')
  })
})

describe('Fault handling event-driven', () => {
  async function publish(payload, messageId) {
    const ch = await mq.createConfirmChannel()
    ch.publish('agentris.events', 'sale.recorded', Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)), {
      persistent: true,
      messageId,
      contentType: 'application/json',
    })
    await ch.waitForConfirms()
    await ch.close()
  }

  test('event duplikat (redelivery) hanya dihitung sekali — idempoten', async () => {
    const before = await dailyReport(IDEMPOTENCY_DATE)
    const event = {
      eventId: crypto.randomUUID(),
      eventType: 'sale.recorded',
      eventVersion: 1,
      occurredAt: new Date().toISOString(),
      data: {
        idTransaksi: 'PJ-900001',
        tanggal: IDEMPOTENCY_DATE,
        namaPembeli: 'ShopeeFood',
        totalTransaksi: 17000,
        items: [{ idMenu: 'M006', namaMenu: 'Soto daging bungkus + nasi', jumlah: 1, hargaSatuan: 17000, subtotal: 17000 }],
      },
    }
    await publish(event, event.eventId)
    await publish(event, event.eventId)
    await waitUntil(async () => (await dailyReport(IDEMPOTENCY_DATE)).jumlahTransaksi >= before.jumlahTransaksi + 1)
    await new Promise((r) => setTimeout(r, 500))
    const after = await dailyReport(IDEMPOTENCY_DATE)
    expect(after.totalPemasukan - before.totalPemasukan).toBe(17000)
    expect(after.jumlahTransaksi - before.jumlahTransaksi).toBe(1)
  })

  test('event rusak di-retry lalu masuk dead-letter queue', async () => {
    const ch = await mq.createChannel()
    const { messageCount: before } = await ch.checkQueue('report.sale-recorded.dlq')
    await publish('{"eventType":"sale.recorded","data":{}}', 'poison-it')
    const dead = await waitUntil(async () => {
      const q = await ch.checkQueue('report.sale-recorded.dlq')
      return q.messageCount > before ? q : null
    }, { timeoutMs: 10000 })
    expect(dead.messageCount).toBe(before + 1)

    const msg = await ch.get('report.sale-recorded.dlq', { noAck: true })
    expect(msg.properties.messageId).toBe('poison-it')
    expect(msg.properties.headers['x-retry-count']).toBe(2) // sudah dicoba ulang 2x (maxRetries)
    expect(msg.properties.headers['x-death'][0].reason).toBe('rejected')
    await ch.close()
  })
})
