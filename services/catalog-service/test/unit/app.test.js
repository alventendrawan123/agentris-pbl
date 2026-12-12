'use strict'
// Uji HTTP catalog-service dengan repository palsu. Respons juga divalidasi terhadap
// kontrak OpenAPI (VALIDATE_RESPONSES=true di tests/setup-env.js).
const request = require('supertest')
const { createLogger, createMetrics, signAccessToken } = require('@agentris/shared')
const { createApp, parseIds } = require('../../src/app')

const SECRET = 's'.repeat(40)
const menu = { idMenu: 'M001', namaMenu: 'Soto ayam', kategori: 'Soto', harga: 10000, aktif: true, updatedAt: '2026-12-12T00:00:00.000Z' }

function build(repoOverrides = {}) {
  const repo = {
    list: jest.fn().mockResolvedValue([menu]),
    get: jest.fn().mockResolvedValue(menu),
    create: jest.fn().mockResolvedValue({ ...menu, idMenu: 'M024' }),
    update: jest.fn().mockResolvedValue(null),
    ...repoOverrides,
  }
  const app = createApp({
    repo,
    pool: { query: jest.fn() },
    logger: createLogger('catalog-test'),
    metrics: createMetrics('catalog-test', { collectDefaults: false }),
    jwtSecret: SECRET,
  })
  return { app, repo }
}
const token = (role) => signAccessToken({ id: 'U1', nama: 'T', role }, { secret: SECRET })

describe('catalog-service HTTP', () => {
  test('GET /menus tanpa token -> 401', async () => {
    const { app } = build()
    const res = await request(app).get('/menus')
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('UNAUTHORIZED')
  })

  test('GET /menus?ids=M001,M012 -> 200 dan ids diteruskan sebagai array', async () => {
    const { app, repo } = build()
    const res = await request(app).get('/menus?ids=M001,M012&aktif=true').set('Authorization', `Bearer ${token('kasir')}`)
    expect(res.status).toBe(200)
    expect(res.body.data[0].idMenu).toBe('M001')
    expect(repo.list).toHaveBeenCalledWith({ ids: ['M001', 'M012'], kategori: undefined, aktif: true })
  })

  test('query tidak sesuai kontrak -> 400', async () => {
    const { app } = build()
    const res = await request(app).get('/menus?kategori=Pizza').set('Authorization', `Bearer ${token('kasir')}`)
    expect(res.status).toBe(400)
  })

  test('POST /menus oleh kasir -> 403, oleh owner -> 201', async () => {
    const { app } = build()
    const body = { namaMenu: 'Soto babat', kategori: 'Soto', harga: 15000 }
    expect((await request(app).post('/menus').set('Authorization', `Bearer ${token('kasir')}`).send(body)).status).toBe(403)
    const created = await request(app).post('/menus').set('Authorization', `Bearer ${token('owner')}`).send(body)
    expect(created.status).toBe(201)
    expect(created.body.idMenu).toBe('M024')
  })

  test('PATCH menu tidak ada -> 404', async () => {
    const { app } = build()
    const res = await request(app).patch('/menus/M099').set('Authorization', `Bearer ${token('owner')}`).send({ harga: 1 })
    expect(res.status).toBe(404)
  })

  test('path di luar kontrak -> 404', async () => {
    const { app } = build()
    expect((await request(app).get('/admin').set('Authorization', `Bearer ${token('owner')}`)).status).toBe(404)
  })

  test('/health & /metrics tersedia tanpa token', async () => {
    const { app } = build()
    expect((await request(app).get('/health')).status).toBe(200)
    const metrics = await request(app).get('/metrics')
    expect(metrics.text).toContain('http_server_request_duration_seconds')
  })

  test('parseIds menghapus duplikat', () => {
    expect(parseIds(['M001', 'M001', 'M002'])).toEqual(['M001', 'M002'])
    expect(parseIds('M001,M002')).toEqual(['M001', 'M002'])
    expect(parseIds(undefined)).toBeUndefined()
  })
})
