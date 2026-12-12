'use strict'
const { createCatalogClient } = require('../../src/catalogClient')
const { withRetry } = require('../../src/retry')

const logger = { info() {}, warn() {}, error() {} }
const soto = { idMenu: 'M001', namaMenu: 'Soto ayam', kategori: 'Soto', harga: 10000, aktif: true }

function fakeCache(initial = []) {
  const store = new Map(initial.map((m) => [m.idMenu, m]))
  return {
    upsertMenus: jest.fn(async (menus) => menus.forEach((m) => store.set(m.idMenu, m))),
    getMenus: jest.fn(async (ids) => ids.filter((id) => store.has(id)).map((id) => store.get(id))),
  }
}

const connRefused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
const FAST = { retries: 1, retryBaseDelayMs: 1, requestTimeoutMs: 50, breakerTimeoutMs: 500, volumeThreshold: 2, resetTimeoutMs: 60000 }

describe('withRetry', () => {
  test('mengulang error transien lalu berhasil', async () => {
    const fn = jest.fn().mockRejectedValueOnce(connRefused()).mockResolvedValueOnce('ok')
    await expect(withRetry(fn, { retries: 2, baseDelayMs: 1 })).resolves.toBe('ok')
    expect(fn).toHaveBeenCalledTimes(2)
  })

  test('tidak mengulang jika shouldRetry false (mis. 4xx)', async () => {
    const fn = jest.fn().mockRejectedValue(new Error('400'))
    await expect(withRetry(fn, { retries: 3, baseDelayMs: 1, shouldRetry: () => false })).rejects.toThrow('400')
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe('catalog client (circuit breaker + fallback)', () => {
  let client
  afterEach(() => client?.shutdown())

  test('sukses: harga dari catalog & cache diperbarui', async () => {
    const http = { get: jest.fn().mockResolvedValue({ data: { data: [soto] } }) }
    const cache = fakeCache()
    client = createCatalogClient({ http, baseUrl: 'http://catalog', cache, logger, options: FAST })
    await expect(client.getMenus(['M001'], 'Bearer t')).resolves.toEqual({ source: 'catalog', menus: [soto] })
    expect(http.get).toHaveBeenCalledWith('http://catalog/menus', expect.objectContaining({ params: { ids: 'M001' } }))
    expect(cache.upsertMenus).toHaveBeenCalledWith([soto])
  })

  test('catalog mati: retry lalu fallback ke cache', async () => {
    const http = { get: jest.fn().mockRejectedValue(connRefused()) }
    client = createCatalogClient({ http, baseUrl: 'http://catalog', cache: fakeCache([soto]), logger, options: FAST })
    await expect(client.getMenus(['M001'], 'Bearer t')).resolves.toEqual({ source: 'cache', menus: [soto] })
    expect(http.get).toHaveBeenCalledTimes(2) // 1 percobaan + 1 retry
  })

  test('breaker OPEN setelah ambang gagal: catalog tidak dipanggil lagi (fail fast)', async () => {
    const http = { get: jest.fn().mockRejectedValue(connRefused()) }
    client = createCatalogClient({ http, baseUrl: 'http://catalog', cache: fakeCache([soto]), logger, options: FAST })
    await client.getMenus(['M001'], 'Bearer t')
    await client.getMenus(['M001'], 'Bearer t')
    expect(client.state()).toBe('open')
    const callsWhenOpened = http.get.mock.calls.length
    const result = await client.getMenus(['M001'], 'Bearer t')
    expect(result.source).toBe('cache')
    expect(http.get.mock.calls.length).toBe(callsWhenOpened)
  })

  test('catalog mati dan menu belum di-cache -> 503 CATALOG_UNAVAILABLE', async () => {
    const http = { get: jest.fn().mockRejectedValue(connRefused()) }
    client = createCatalogClient({ http, baseUrl: 'http://catalog', cache: fakeCache(), logger, options: FAST })
    await expect(client.getMenus(['M001'], 'Bearer t')).rejects.toMatchObject({ status: 503, code: 'CATALOG_UNAVAILABLE' })
  })

  test('4xx dari catalog tidak di-retry & tidak membuka breaker', async () => {
    const err401 = Object.assign(new Error('401'), { response: { status: 401 } })
    const http = { get: jest.fn().mockRejectedValue(err401) }
    client = createCatalogClient({ http, baseUrl: 'http://catalog', cache: fakeCache([soto]), logger, options: FAST })
    for (let i = 0; i < 3; i += 1) {
      await expect(client.getMenus(['M001'], 'Bearer t')).rejects.toMatchObject({ status: 502 })
    }
    expect(http.get).toHaveBeenCalledTimes(3)
    expect(client.state()).toBe('closed')
  })
})
