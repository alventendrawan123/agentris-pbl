'use strict'
// Metrics Prometheus per service. Registry dibuat per app (bukan global) supaya
// beberapa service bisa dijalankan dalam satu proses saat integration test.
const client = require('prom-client')

function createMetrics(service, { collectDefaults = true } = {}) {
  const registry = new client.Registry()
  registry.setDefaultLabels({ service })
  if (collectDefaults) client.collectDefaultMetrics({ register: registry })

  const httpDuration = new client.Histogram({
    name: 'http_server_request_duration_seconds',
    help: 'Durasi request HTTP yang dilayani service',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  })

  const counter = (name, help, labelNames = []) =>
    new client.Counter({ name, help, labelNames, registers: [registry] })
  const gauge = (name, help, labelNames = []) =>
    new client.Gauge({ name, help, labelNames, registers: [registry] })

  return { client, registry, httpDuration, counter, gauge }
}

module.exports = { createMetrics }
