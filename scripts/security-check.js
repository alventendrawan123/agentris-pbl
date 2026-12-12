'use strict'
// Checklist keamanan dasar yang diuji langsung ke gateway (bukti untuk laporan BAB III).
// Pemakaian: node scripts/security-check.js   (stack harus aktif)
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

for (const line of fs.readFileSync(path.resolve(__dirname, '../.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
}
const BASE = process.env.BASE_URL || 'http://localhost:8080'
const results = []
const record = (item, ok, evidence) => results.push({ item, ok, evidence })

async function req(method, url, { token, body, rawBody, headers = {} } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: rawBody ?? (body ? JSON.stringify(body) : undefined),
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, body: json, headers: res.headers }
}

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')

;(async () => {
  const owner = await req('POST', '/api/auth/login', { body: { email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD } })
  const ownerToken = owner.body.accessToken
  const kasir = await req('POST', '/api/auth/login', { body: { email: process.env.KASIR_EMAIL, password: process.env.KASIR_PASSWORD } })
  const kasirToken = kasir.body.accessToken

  // 1. Autentikasi JWT wajib
  const noToken = await req('GET', '/api/reports/daily')
  record('Endpoint selain login wajib JWT', noToken.status === 401, `GET /api/reports/daily tanpa token -> ${noToken.status}`)

  // 2. Token palsu (signature dibuat dengan secret lain)
  const header = b64url({ alg: 'HS256', typ: 'JWT' })
  const payload = b64url({ sub: 'U001', role: 'owner', iss: 'agentris-sales-service', aud: 'agentris-api', exp: Math.floor(Date.now() / 1000) + 600 })
  const sig = crypto.createHmac('sha256', 'secret-penyerang-yang-salah-123456789').update(`${header}.${payload}`).digest('base64url')
  const forged = await req('GET', '/api/sales', { token: `${header}.${payload}.${sig}` })
  record('Token dengan signature palsu ditolak', forged.status === 401, `-> ${forged.status} ${forged.body.error?.message}`)

  // 3. alg=none attack
  const none = await req('GET', '/api/sales', { token: `${b64url({ alg: 'none', typ: 'JWT' })}.${payload}.` })
  record('Serangan alg=none ditolak (algoritma dipaksa HS256)', none.status === 401, `-> ${none.status}`)

  // 4. Otorisasi berbasis role
  const kasirCreate = await req('POST', '/api/catalog/menus', { token: kasirToken, body: { namaMenu: 'Uji', kategori: 'Soto', harga: 1000 } })
  record('Role kasir tidak boleh ubah katalog (RBAC)', kasirCreate.status === 403, `POST /api/catalog/menus sebagai kasir -> ${kasirCreate.status}`)

  // 5. Validasi input berdasar kontrak OpenAPI
  const negative = await req('POST', '/api/sales', { token: ownerToken, body: { items: [{ idMenu: 'M001', jumlah: -3 }] } })
  const extra = await req('POST', '/api/sales', { token: ownerToken, body: { items: [{ idMenu: 'M001', jumlah: 1, harga: 1 }] } })
  const sqli = await req('GET', "/api/catalog/menus/M001'%20OR%201=1--", { token: ownerToken })
  record(
    'Validasi input (OpenAPI): angka negatif, field asing, injeksi',
    negative.status === 400 && extra.status === 400 && sqli.status === 400,
    `jumlah:-3 -> ${negative.status}; field "harga" disusupkan -> ${extra.status}; idMenu berisi SQL -> ${sqli.status}`,
  )
  const badJson = await req('POST', '/api/sales', { token: ownerToken, rawBody: '{"items": [' })
  record('JSON rusak ditolak rapi (tanpa stack trace)', badJson.status === 400 && !JSON.stringify(badJson.body).includes('at '), `-> ${badJson.status} ${badJson.body.error?.code}`)

  // 6. Batas ukuran body
  const big = await req('POST', '/api/sales', { token: ownerToken, rawBody: JSON.stringify({ items: [], pad: 'x'.repeat(200 * 1024) }) })
  record('Body > 100 KB ditolak', big.status === 413, `-> ${big.status}`)

  // 7. Security headers (helmet)
  const h = (await req('GET', '/api/catalog/menus', { token: ownerToken })).headers
  const wanted = ['x-content-type-options', 'x-frame-options', 'strict-transport-security', 'content-security-policy']
  const missing = wanted.filter((k) => !h.get(k))
  record('Security headers (helmet)', missing.length === 0 && !h.get('x-powered-by'), missing.length ? `hilang: ${missing}` : `${wanted.join(', ')} ada; x-powered-by tidak ada`)

  // 8. Pesan login tidak membocorkan email terdaftar
  const unknownUser = await req('POST', '/api/auth/login', { body: { email: 'tidakada@agentris.id', password: 'password-apa-saja' } })
  const wrongPass = await req('POST', '/api/auth/login', { body: { email: process.env.OWNER_EMAIL, password: 'password-apa-saja' } })
  record('Login gagal: pesan sama untuk email tidak terdaftar & password salah', unknownUser.body.error?.message === wrongPass.body.error?.message, `"${wrongPass.body.error?.message}"`)

  // 9. Rate limit login (brute force)
  const statuses = []
  for (let i = 0; i < 15; i += 1) {
    statuses.push((await req('POST', '/api/auth/login', { body: { email: process.env.OWNER_EMAIL, password: `tebakan-ke-${i}-xx` } })).status)
  }
  record('Rate limit login (brute force) -> 429', statuses.includes(429), `15 percobaan: ${statuses.join(',')}`)

  // 10. Endpoint internal tidak terekspos
  const metrics = await req('GET', '/metrics')
  record('/metrics & port service tidak diekspos lewat gateway', metrics.status === 404, `GET /metrics -> ${metrics.status}`)

  console.log('\n| No | Checklist | Hasil | Bukti |\n|---|---|---|---|')
  results.forEach((r, i) => console.log(`| ${i + 1} | ${r.item} | ${r.ok ? 'LULUS' : 'GAGAL'} | ${r.evidence} |`))
  const failed = results.filter((r) => !r.ok).length
  console.log(`\n${results.length - failed}/${results.length} lulus`)
  process.exit(failed ? 1 : 0)
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
