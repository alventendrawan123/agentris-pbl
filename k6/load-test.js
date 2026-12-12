// Load test k6 lewat API Gateway (JWT). Dijalankan dari container k6 di jaringan compose:
//   docker compose --profile tools run --rm k6
// Hasil: docs/k6-report.html (grafik), docs/k6-summary.json, dan metrik k6 di Prometheus/Grafana.
import http from 'k6/http'
import { check, group, sleep } from 'k6'
import { Counter, Trend } from 'k6/metrics'

const BASE = __ENV.BASE_URL || 'http://localhost:8080'
const salesCreated = new Counter('sales_created')
const saleDuration = new Trend('create_sale_duration', true)

export const options = {
  scenarios: {
    kasir_mencatat: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '20s', target: 20 }, // pemanasan
        { duration: '40s', target: 50 }, // beban puncak (jam makan siang)
        { duration: '40s', target: 50 }, // bertahan
        { duration: '20s', target: 0 }, // turun
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'], // error rate < 1%
    http_req_duration: ['p(95)<500'], // p95 semua request < 500 ms
    'http_req_duration{endpoint:create_sale}': ['p(95)<800'],
    checks: ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
}

export function setup() {
  const res = http.post(
    `${BASE}/api/auth/login`,
    JSON.stringify({ email: __ENV.OWNER_EMAIL, password: __ENV.OWNER_PASSWORD }),
    { headers: { 'Content-Type': 'application/json' }, tags: { endpoint: 'login' } },
  )
  check(res, { 'login 200': (r) => r.status === 200 })
  const token = res.json('accessToken')
  const menus = http.get(`${BASE}/api/catalog/menus?aktif=true`, { headers: { Authorization: `Bearer ${token}` } })
  return { token, menuIds: menus.json('data').map((m) => m.idMenu) }
}

const CHANNELS = ['Umum', 'Umum', 'GoFood', 'ShopeeFood']
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)]

export default function (data) {
  const params = (endpoint) => ({
    headers: { Authorization: `Bearer ${data.token}`, 'Content-Type': 'application/json' },
    tags: { endpoint },
  })

  group('lihat menu', () => {
    const r = http.get(`${BASE}/api/catalog/menus?aktif=true`, params('list_menus'))
    check(r, { 'menu 200': (x) => x.status === 200 })
  })

  group('catat penjualan', () => {
    const items = []
    const n = 1 + Math.floor(Math.random() * 3)
    for (let i = 0; i < n; i += 1) items.push({ idMenu: pick(data.menuIds), jumlah: 1 + Math.floor(Math.random() * 3) })
    const r = http.post(`${BASE}/api/sales`, JSON.stringify({ namaPembeli: pick(CHANNELS), items }), params('create_sale'))
    const ok = check(r, { 'penjualan 201': (x) => x.status === 201 })
    if (ok) salesCreated.add(1)
    saleDuration.add(r.timings.duration)
  })

  group('lihat laporan', () => {
    const r = http.get(`${BASE}/api/reports/daily`, params('daily_report'))
    check(r, { 'laporan 200': (x) => x.status === 200 })
  })

  sleep(0.5 + Math.random() * 0.5)
}
