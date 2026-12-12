'use strict'
// Menghasilkan observability/grafana/dashboards/agentris.json (di-provision otomatis oleh Grafana).
// Jalankan ulang setelah mengubah panel:  node scripts/build-grafana-dashboard.js
const fs = require('node:fs')
const path = require('node:path')

const PROM = { type: 'prometheus', uid: 'prometheus' }
const LOKI = { type: 'loki', uid: 'loki' }
let nextId = 1

function timeseries(title, targets, gridPos, { unit = 'short', description, stack = false } = {}) {
  return {
    id: nextId++,
    type: 'timeseries',
    title,
    description,
    datasource: PROM,
    gridPos,
    fieldConfig: {
      defaults: {
        unit,
        custom: { lineWidth: 2, fillOpacity: stack ? 30 : 10, stacking: { mode: stack ? 'normal' : 'none' } },
      },
      overrides: [],
    },
    options: { legend: { displayMode: 'table', placement: 'bottom', calcs: ['lastNotNull', 'max'] }, tooltip: { mode: 'multi' } },
    targets: targets.map(([expr, legendFormat], i) => ({ refId: String.fromCharCode(65 + i), datasource: PROM, expr, legendFormat })),
  }
}

function stat(title, expr, gridPos, { unit = 'short', mappings = [], thresholds, description } = {}) {
  return {
    id: nextId++,
    type: 'stat',
    title,
    description,
    datasource: PROM,
    gridPos,
    fieldConfig: {
      defaults: {
        unit,
        mappings,
        thresholds: thresholds || { mode: 'absolute', steps: [{ color: 'green', value: null }] },
      },
      overrides: [],
    },
    options: { colorMode: 'background', graphMode: 'none', reduceOptions: { calcs: ['lastNotNull'] } },
    targets: [{ refId: 'A', datasource: PROM, expr, instant: false }],
  }
}

const row = (title, y) => ({ id: nextId++, type: 'row', title, collapsed: false, gridPos: { h: 1, w: 24, x: 0, y }, panels: [] })

const panels = [
  row('Golden signals (per service)', 0),
  timeseries('Throughput (req/s)', [
    ['sum by (service) (rate(http_server_request_duration_seconds_count{route!="unmatched"}[1m]))', '{{service}}'],
  ], { h: 8, w: 8, x: 0, y: 1 }, { unit: 'reqps' }),
  timeseries('Latency p95', [
    ['histogram_quantile(0.95, sum by (le, service) (rate(http_server_request_duration_seconds_bucket[1m])))', '{{service}} p95'],
  ], { h: 8, w: 8, x: 8, y: 1 }, { unit: 's' }),
  timeseries('Error rate 5xx (%)', [
    ['100 * sum by (service) (rate(http_server_request_duration_seconds_count{status_code=~"5.."}[1m])) / clamp_min(sum by (service) (rate(http_server_request_duration_seconds_count[1m])), 1e-9)', '{{service}}'],
  ], { h: 8, w: 8, x: 16, y: 1 }, { unit: 'percent' }),

  row('Resilience: sales -> catalog (circuit breaker + retry)', 9),
  stat('Circuit breaker catalog', 'max(catalog_circuit_breaker_state)', { h: 6, w: 6, x: 0, y: 10 }, {
    description: '0 = CLOSED (normal), 1 = HALF-OPEN (uji coba), 2 = OPEN (catalog dianggap mati, pakai fallback cache)',
    mappings: [{ type: 'value', options: { 0: { text: 'CLOSED', color: 'green' }, 1: { text: 'HALF-OPEN', color: 'orange' }, 2: { text: 'OPEN', color: 'red' } } }],
    thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 1 }, { color: 'red', value: 2 }] },
  }),
  timeseries('Panggilan ke catalog per hasil', [
    ['sum by (result) (rate(catalog_client_calls_total[1m]))', '{{result}}'],
    ['sum(rate(catalog_client_retries_total[1m]))', 'retry'],
  ], { h: 6, w: 10, x: 6, y: 10 }, { unit: 'ops' }),
  timeseries('Nota per sumber harga', [
    ['sum by (sumber_harga) (rate(sales_recorded_total[1m])) * 60', '{{sumber_harga}}'],
  ], { h: 6, w: 8, x: 16, y: 10 }, { unit: 'short', description: 'Nota/menit; "cache" = tercatat saat catalog down (degraded mode)' }),

  row('Event-driven: RabbitMQ (outbox -> sale.recorded -> report)', 16),
  timeseries('Event dipublikasikan vs dikonsumsi', [
    ['sum(rate(events_published_total[1m]))', 'published'],
    ['sum by (result) (rate(events_consumed_total[1m]))', 'consumed: {{result}}'],
  ], { h: 7, w: 10, x: 0, y: 17 }, { unit: 'ops' }),
  stat('Pesan di DLQ', 'max(report_dlq_messages)', { h: 7, w: 4, x: 10, y: 17 }, {
    thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'red', value: 1 }] },
  }),
  stat('Outbox belum terkirim', 'max(sales_outbox_pending)', { h: 7, w: 4, x: 14, y: 17 }, {
    thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 1 }, { color: 'red', value: 50 }] },
  }),
  timeseries('Lag event (detik)', [['max(report_event_lag_seconds)', 'lag']], { h: 7, w: 6, x: 18, y: 17 }, { unit: 's' }),

  row('Bisnis', 24),
  stat('Pemasukan tercatat (sejak start)', 'sum(sales_revenue_rupiah_total)', { h: 5, w: 8, x: 0, y: 25 }, { unit: 'currencyIDR' }),
  stat('Jumlah nota (sejak start)', 'sum(sales_recorded_total)', { h: 5, w: 8, x: 8, y: 25 }),
  stat('Login gagal / rate limited (1 jam)', 'round(sum(increase(auth_login_total{result!="success"}[1h])))', { h: 5, w: 8, x: 16, y: 25 }, {
    thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, { color: 'orange', value: 5 }, { color: 'red', value: 20 }] },
  }),

  row('Load test k6 (remote write)', 30),
  timeseries('k6 request rate & VU', [
    ['sum(rate(k6_http_reqs_total[30s]))', 'req/s'],
    ['max(k6_vus)', 'VU aktif'],
  ], { h: 7, w: 12, x: 0, y: 31 }),
  timeseries('k6 response time', [
    ['max(k6_http_req_duration_p95)', 'p95'],
    ['max(k6_http_req_duration_p99)', 'p99'],
    ['max(k6_http_req_duration_avg)', 'avg'],
  ], { h: 7, w: 12, x: 12, y: 31 }, { unit: 's' }),

  row('Log terpusat (Loki)', 38),
  {
    id: nextId++,
    type: 'logs',
    title: 'Log warning & error semua service (klik trace_id -> Jaeger)',
    datasource: LOKI,
    gridPos: { h: 10, w: 24, x: 0, y: 39 },
    options: { showTime: true, wrapLogMessage: true, sortOrder: 'Descending', enableLogDetails: true },
    targets: [{ refId: 'A', datasource: LOKI, expr: '{app="agentris-pbl", level=~"warn|error"}' }],
  },
]

const dashboard = {
  uid: 'agentris-overview',
  title: 'Agentris PBL — Microservices Overview',
  tags: ['agentris', 'pbl'],
  timezone: 'browser',
  schemaVersion: 39,
  version: 1,
  refresh: '5s',
  time: { from: 'now-15m', to: 'now' },
  panels,
  templating: { list: [] },
  annotations: { list: [] },
}

const out = path.resolve(__dirname, '../observability/grafana/dashboards/agentris.json')
fs.writeFileSync(out, `${JSON.stringify(dashboard, null, 2)}\n`)
console.log(`dashboard ditulis: ${out} (${panels.length} panel)`)
