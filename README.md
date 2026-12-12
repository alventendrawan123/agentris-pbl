# Agentris PBL — Prototipe Microservice Pencatatan Penjualan Soto Bathok

Tugas 2 Pemrograman Berorientasi Layanan (IT9433). Domain diambil dari capstone **Agentris**
(agen pencatatan penjualan warung Soto Bathok Pak Tris): katalog menu, pencatatan nota, dan rekap harian.

| Service | Port internal | Tanggung jawab | Komunikasi |
|---|---|---|---|
| `catalog-service` | 3001 | Menu & harga (23 menu dari `referensi_menu.csv` capstone) | REST |
| `sales-service` | 3002 | Login JWT, pencatatan nota | REST sinkron ke catalog (circuit breaker + retry), publish `sale.recorded` via outbox |
| `report-service` | 3003 | Rekap penjualan harian (PB-01, PB-05) | Consume `sale.recorded` (retry queue + DLQ, idempoten) |
| `gateway` (Nginx) | 8080 (host) | Satu pintu masuk, rate limit | — |

Kontrak ditulis lebih dulu di [`contracts/`](contracts/) (OpenAPI 3 + JSON Schema/AsyncAPI) dan dipakai
langsung oleh service untuk memvalidasi request/response.

## Menjalankan

```bash
cp .env.example .env          # lalu ganti semua password/secret
docker compose up -d --build  # 10 container: 3 service, gateway, Postgres, RabbitMQ, Prometheus, Grafana, Loki, Jaeger
npm ci
npm run smoke                 # uji end-to-end lewat gateway
```

| URL | Isi |
|---|---|
| http://localhost:8080 | API Gateway (`/api/auth/login`, `/api/catalog/menus`, `/api/sales`, `/api/reports/daily`) |
| http://localhost:3300 | Grafana (dashboard "Agentris PBL — Microservices Overview"; admin / `GRAFANA_ADMIN_PASSWORD`) |
| http://localhost:16686 | Jaeger (distributed tracing) |
| http://localhost:9090 | Prometheus |
| http://localhost:15672 | RabbitMQ Management (queue, retry queue, DLQ) |

## Perintah penting

```bash
npm run lint                 # ESLint
npm run lint:contracts       # validasi OpenAPI & JSON Schema
npm run test:unit            # unit test + coverage
npm run test:integration     # 3 service + Postgres + RabbitMQ sungguhan (butuh `docker compose up -d postgres rabbitmq`)
node scripts/demo-resilience.js circuit-breaker   # matikan catalog -> fallback -> breaker OPEN -> pulih
node scripts/demo-resilience.js dlq               # pesan rusak -> retry 3x -> DLQ
node scripts/demo-resilience.js idempotency       # event duplikat dihitung sekali
node scripts/security-check.js                    # checklist keamanan dasar
docker compose --profile tools run --rm k6        # load test -> docs/k6-report.html
```

CI/CD: [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml) — lint → test → build & push image ke GHCR → deploy (docker compose + smoke test).
