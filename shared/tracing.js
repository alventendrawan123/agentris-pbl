'use strict'
// Dimuat paling awal lewat `node --require @agentris/shared/tracing` agar modul
// http/express/pg/amqplib sempat di-patch sebelum dipakai service.
// Nama service diambil dari OTEL_SERVICE_NAME, tujuan ekspor dari
// OTEL_EXPORTER_OTLP_ENDPOINT (mis. http://jaeger:4318). Tanpa endpoint -> tracing mati.
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT

if (endpoint && process.env.OTEL_SDK_DISABLED !== 'true') {
  const { NodeSDK } = require('@opentelemetry/sdk-node')
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http')
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http')
  const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express')
  const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg')
  const { AmqplibInstrumentation } = require('@opentelemetry/instrumentation-amqplib')

  const NOISY_PATHS = new Set(['/health', '/metrics'])

  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation({
        // Scrape Prometheus & healthcheck tidak perlu jadi trace.
        ignoreIncomingRequestHook: (req) => NOISY_PATHS.has((req.url || '').split('?')[0]),
      }),
      new ExpressInstrumentation(),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new AmqplibInstrumentation(),
    ],
  })

  sdk.start()

  const shutdown = () => {
    sdk.shutdown().catch(() => {})
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}
