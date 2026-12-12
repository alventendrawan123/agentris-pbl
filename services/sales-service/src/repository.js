'use strict'
const crypto = require('node:crypto')
const bcrypt = require('bcryptjs')
const { propagation, context } = require('@opentelemetry/api')
const { withTransaction, TOPOLOGY } = require('@agentris/shared')

async function migrate(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            VARCHAR(20)  PRIMARY KEY,
      nama          VARCHAR(100) NOT NULL,
      email         VARCHAR(150) NOT NULL UNIQUE,
      password_hash VARCHAR(100) NOT NULL,
      role          VARCHAR(20)  NOT NULL CHECK (role IN ('owner', 'kasir'))
    );
    CREATE TABLE IF NOT EXISTS menu_cache (
      id_menu   VARCHAR(10)  PRIMARY KEY,
      nama_menu VARCHAR(100) NOT NULL,
      kategori  VARCHAR(50)  NOT NULL,
      harga     INTEGER      NOT NULL,
      aktif     BOOLEAN      NOT NULL,
      cached_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
    CREATE SEQUENCE IF NOT EXISTS penjualan_seq;
    CREATE TABLE IF NOT EXISTS penjualan (
      id_transaksi    VARCHAR(20)  PRIMARY KEY,
      user_id         VARCHAR(20)  REFERENCES users(id),
      tanggal         DATE         NOT NULL,
      nama_pembeli    VARCHAR(30)  NOT NULL DEFAULT 'Umum',
      total_transaksi INTEGER      NOT NULL CHECK (total_transaksi >= 0),
      sumber_harga    VARCHAR(10)  NOT NULL,
      created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_penjualan_tanggal ON penjualan (tanggal);
    CREATE TABLE IF NOT EXISTS penjualan_detail (
      id_detail    BIGSERIAL    PRIMARY KEY,
      id_transaksi VARCHAR(20)  NOT NULL REFERENCES penjualan(id_transaksi) ON DELETE CASCADE,
      id_menu      VARCHAR(10)  NOT NULL,
      nama_menu    VARCHAR(100) NOT NULL,
      jumlah       INTEGER      NOT NULL CHECK (jumlah > 0),
      harga_satuan INTEGER      NOT NULL CHECK (harga_satuan >= 0),
      subtotal     INTEGER      NOT NULL CHECK (subtotal = jumlah * harga_satuan)
    );
    -- Transactional outbox: event ditulis dalam transaksi yang sama dengan nota,
    -- lalu dipublikasikan ke RabbitMQ oleh publisher terpisah (at-least-once).
    CREATE TABLE IF NOT EXISTS outbox (
      event_id     UUID         PRIMARY KEY,
      routing_key  VARCHAR(100) NOT NULL,
      payload      JSONB        NOT NULL,
      trace_headers JSONB       NOT NULL DEFAULT '{}'::jsonb,
      attempts     INTEGER      NOT NULL DEFAULT 0,
      created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      published_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox (created_at) WHERE published_at IS NULL;
  `)
}

async function seedUsers(pool, users) {
  for (const u of users) {
    if (!u.email || !u.password) continue
    const hash = await bcrypt.hash(u.password, 10)
    await pool.query(
      `INSERT INTO users (id, nama, email, password_hash, role) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash, nama = EXCLUDED.nama`,
      [u.id, u.nama, u.email.toLowerCase(), hash, u.role],
    )
  }
}

function toSale(row, items) {
  return {
    idTransaksi: row.id_transaksi,
    tanggal: row.tanggal,
    namaPembeli: row.nama_pembeli,
    totalTransaksi: row.total_transaksi,
    sumberHarga: row.sumber_harga,
    items: items.map((i) => ({
      idMenu: i.id_menu,
      namaMenu: i.nama_menu,
      jumlah: i.jumlah,
      hargaSatuan: i.harga_satuan,
      subtotal: i.subtotal,
    })),
    createdAt: row.created_at.toISOString(),
  }
}

function createSalesRepository(pool) {
  async function loadItems(ids) {
    if (!ids.length) return new Map()
    const { rows } = await pool.query(
      'SELECT * FROM penjualan_detail WHERE id_transaksi = ANY($1) ORDER BY id_detail',
      [ids],
    )
    const map = new Map()
    for (const r of rows) {
      if (!map.has(r.id_transaksi)) map.set(r.id_transaksi, [])
      map.get(r.id_transaksi).push(r)
    }
    return map
  }

  return {
    async findUserByEmail(email) {
      const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()])
      return rows[0] || null
    },

    // Nota + detail + event outbox disimpan ATOMIK dalam satu transaksi database.
    async createSale({ userId, tanggal, namaPembeli, sumberHarga, lines, totalTransaksi }) {
      return withTransaction(pool, async (client) => {
        const { rows: seq } = await client.query("SELECT nextval('penjualan_seq') AS n")
        const idTransaksi = `PJ-${String(seq[0].n).padStart(6, '0')}`
        const { rows } = await client.query(
          `INSERT INTO penjualan (id_transaksi, user_id, tanggal, nama_pembeli, total_transaksi, sumber_harga)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [idTransaksi, userId, tanggal, namaPembeli, totalTransaksi, sumberHarga],
        )
        const detailRows = []
        for (const l of lines) {
          const { rows: d } = await client.query(
            `INSERT INTO penjualan_detail (id_transaksi, id_menu, nama_menu, jumlah, harga_satuan, subtotal)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [idTransaksi, l.idMenu, l.namaMenu, l.jumlah, l.hargaSatuan, l.subtotal],
          )
          detailRows.push(d[0])
        }
        const sale = toSale(rows[0], detailRows)

        const event = {
          eventId: crypto.randomUUID(),
          eventType: 'sale.recorded',
          eventVersion: 1,
          occurredAt: sale.createdAt,
          data: {
            idTransaksi: sale.idTransaksi,
            tanggal: sale.tanggal,
            namaPembeli: sale.namaPembeli,
            totalTransaksi: sale.totalTransaksi,
            sumberHarga: sale.sumberHarga,
            items: sale.items,
          },
        }
        // Simpan trace context saat ini agar publish (yang terjadi belakangan) tetap
        // menjadi bagian dari trace request POST /sales.
        const traceHeaders = {}
        propagation.inject(context.active(), traceHeaders)
        await client.query(
          'INSERT INTO outbox (event_id, routing_key, payload, trace_headers) VALUES ($1, $2, $3, $4)',
          [event.eventId, TOPOLOGY.saleRecordedKey, event, traceHeaders],
        )
        return { sale, eventId: event.eventId }
      })
    },

    async listSales({ tanggal, limit = 20 }) {
      const params = []
      let where = ''
      if (tanggal) {
        params.push(tanggal)
        where = 'WHERE tanggal = $1'
      }
      params.push(limit)
      const { rows } = await pool.query(
        `SELECT * FROM penjualan ${where} ORDER BY created_at DESC, id_transaksi DESC LIMIT $${params.length}`,
        params,
      )
      const items = await loadItems(rows.map((r) => r.id_transaksi))
      return rows.map((r) => toSale(r, items.get(r.id_transaksi) || []))
    },

    async getSale(idTransaksi) {
      const { rows } = await pool.query('SELECT * FROM penjualan WHERE id_transaksi = $1', [idTransaksi])
      if (!rows[0]) return null
      const items = await loadItems([idTransaksi])
      return toSale(rows[0], items.get(idTransaksi) || [])
    },
  }
}

// Cache harga terakhir dari catalog — dipakai fallback circuit breaker.
function createMenuCache(pool) {
  return {
    async upsertMenus(menus) {
      for (const m of menus) {
        await pool.query(
          `INSERT INTO menu_cache (id_menu, nama_menu, kategori, harga, aktif, cached_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (id_menu) DO UPDATE SET nama_menu = EXCLUDED.nama_menu, kategori = EXCLUDED.kategori,
             harga = EXCLUDED.harga, aktif = EXCLUDED.aktif, cached_at = NOW()`,
          [m.idMenu, m.namaMenu, m.kategori, m.harga, m.aktif],
        )
      }
    },
    async getMenus(ids) {
      const { rows } = await pool.query('SELECT * FROM menu_cache WHERE id_menu = ANY($1)', [ids])
      return rows.map((r) => ({
        idMenu: r.id_menu,
        namaMenu: r.nama_menu,
        kategori: r.kategori,
        harga: r.harga,
        aktif: r.aktif,
      }))
    },
  }
}

module.exports = { migrate, seedUsers, createSalesRepository, createMenuCache }
