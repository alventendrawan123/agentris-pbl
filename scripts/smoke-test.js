'use strict'
// Smoke test end-to-end LEWAT API GATEWAY:
// login -> lihat menu -> catat penjualan -> laporan harian ter-update (via RabbitMQ) -> cek keamanan dasar.
// Pemakaian: node scripts/smoke-test.js [BASE_URL]   (default http://localhost:8080)
const fs = require('node:fs')
const path = require('node:path')

function loadDotEnv() {
  const file = path.resolve(__dirname, '../.env')
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
}
loadDotEnv()

const BASE = process.argv[2] || process.env.BASE_URL || 'http://localhost:8080'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failures = 0

function check(name, condition, info = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
  if (!condition) failures += 1
}

async function call(method, url, { token, body } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: res.status, body: json, headers: res.headers }
}

async function waitForGateway() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${BASE}/health`)
      if (r.ok) return
    } catch {
      /* belum siap */
    }
    await sleep(2000)
  }
  throw new Error(`Gateway ${BASE} tidak merespons`)
}

;(async () => {
  console.log(`Smoke test -> ${BASE}`)
  await waitForGateway()

  for (const svc of ['catalog', 'sales', 'report']) {
    const h = await call('GET', `/health/${svc}`)
    check(`health ${svc}-service`, h.status === 200, JSON.stringify(h.body.checks || {}))
  }

  const noToken = await call('GET', '/api/sales')
  check('tanpa JWT ditolak 401', noToken.status === 401, noToken.body?.error?.code)

  const badLogin = await call('POST', '/api/auth/login', { body: { email: process.env.OWNER_EMAIL, password: 'password-salah-123' } })
  check('login password salah -> 401', badLogin.status === 401)

  const login = await call('POST', '/api/auth/login', {
    body: { email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD },
  })
  check('login owner -> 200 + JWT', login.status === 200 && Boolean(login.body.accessToken), login.body.user?.role)
  const token = login.body.accessToken
  if (!token) {
    console.error('Login gagal, berhenti.', login.body)
    process.exit(1)
  }

  const invalid = await call('POST', '/api/sales', { token, body: { items: [{ idMenu: 'X1', jumlah: 0 }] } })
  check('input tidak sesuai kontrak -> 400', invalid.status === 400, invalid.body?.error?.code)

  const menus = await call('GET', '/api/catalog/menus?aktif=true', { token })
  check('GET /api/catalog/menus', menus.status === 200 && menus.body.data.length > 0, `${menus.body.data?.length} menu`)
  const soto = menus.body.data.find((m) => m.idMenu === 'M001')
  const teh = menus.body.data.find((m) => m.idMenu === 'M012')

  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
  const before = await call('GET', `/api/reports/daily?tanggal=${today}`, { token })
  check('GET /api/reports/daily (sebelum)', before.status === 200, `total ${before.body.totalPemasukan}`)

  const sale = await call('POST', '/api/sales', {
    token,
    body: { namaPembeli: 'GoFood', items: [{ idMenu: 'M001', jumlah: 2 }, { idMenu: 'M012', jumlah: 2 }] },
  })
  const expectedTotal = 2 * soto.harga + 2 * teh.harga
  check(
    'POST /api/sales -> 201 harga dari catalog',
    sale.status === 201 && sale.body.totalTransaksi === expectedTotal && sale.body.sumberHarga === 'catalog',
    `${sale.body.idTransaksi} total ${sale.body.totalTransaksi}`,
  )

  let after
  for (let i = 0; i < 30; i += 1) {
    after = await call('GET', `/api/reports/daily?tanggal=${today}`, { token })
    if (after.body.totalPemasukan === before.body.totalPemasukan + expectedTotal) break
    await sleep(500)
  }
  check(
    'laporan harian ter-update via event sale.recorded',
    after.body.totalPemasukan === before.body.totalPemasukan + expectedTotal &&
      after.body.jumlahTransaksi === before.body.jumlahTransaksi + 1,
    `total ${before.body.totalPemasukan} -> ${after.body.totalPemasukan}`,
  )

  const detail = await call('GET', `/api/sales/${sale.body.idTransaksi}`, { token })
  check('GET /api/sales/{id}', detail.status === 200 && detail.body.items.length === 2)

  const metricsBlocked = await call('GET', '/metrics')
  check('/metrics tidak diekspos gateway', metricsBlocked.status === 404)

  console.log(failures === 0 ? '\nSMOKE TEST LULUS' : `\nSMOKE TEST GAGAL (${failures})`)
  process.exit(failures === 0 ? 0 : 1)
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
