'use strict'
const seedMenus = require('./seed-menus.json')

async function migrate(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS menus (
      id_menu    VARCHAR(10)  PRIMARY KEY,
      nama_menu  VARCHAR(100) NOT NULL,
      kategori   VARCHAR(50)  NOT NULL,
      harga      INTEGER      NOT NULL CHECK (harga >= 0),
      aktif      BOOLEAN      NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_menus_kategori ON menus (kategori);
  `)
}

// Seed dari referensi_menu.csv capstone (23 menu Soto Bathok Pak Tris).
async function seed(pool) {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM menus')
  if (rows[0].n > 0) return 0
  for (const m of seedMenus) {
    await pool.query(
      'INSERT INTO menus (id_menu, nama_menu, kategori, harga) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [m.idMenu, m.namaMenu, m.kategori, m.harga],
    )
  }
  return seedMenus.length
}

const toMenu = (row) => ({
  idMenu: row.id_menu,
  namaMenu: row.nama_menu,
  kategori: row.kategori,
  harga: row.harga,
  aktif: row.aktif,
  updatedAt: row.updated_at.toISOString(),
})

function createMenuRepository(pool) {
  return {
    async list({ ids, kategori, aktif } = {}) {
      const where = []
      const params = []
      if (ids?.length) {
        params.push(ids)
        where.push(`id_menu = ANY($${params.length})`)
      }
      if (kategori) {
        params.push(kategori)
        where.push(`kategori = $${params.length}`)
      }
      if (typeof aktif === 'boolean') {
        params.push(aktif)
        where.push(`aktif = $${params.length}`)
      }
      const sql = `SELECT * FROM menus ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id_menu`
      const { rows } = await pool.query(sql, params)
      return rows.map(toMenu)
    },

    async get(idMenu) {
      const { rows } = await pool.query('SELECT * FROM menus WHERE id_menu = $1', [idMenu])
      return rows[0] ? toMenu(rows[0]) : null
    },

    async create({ namaMenu, kategori, harga, aktif = true }) {
      // id berikutnya M024, M025, ... (advisory lock mencegah bentrok id saat paralel).
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('SELECT pg_advisory_xact_lock(42)')
        const { rows: last } = await client.query(
          "SELECT COALESCE(MAX(SUBSTRING(id_menu FROM 2)::int), 0) AS n FROM menus WHERE id_menu ~ '^M[0-9]{3}$'",
        )
        const idMenu = `M${String(last[0].n + 1).padStart(3, '0')}`
        const { rows } = await client.query(
          'INSERT INTO menus (id_menu, nama_menu, kategori, harga, aktif) VALUES ($1, $2, $3, $4, $5) RETURNING *',
          [idMenu, namaMenu, kategori, harga, aktif],
        )
        await client.query('COMMIT')
        return toMenu(rows[0])
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },

    async update(idMenu, patch) {
      const columns = { namaMenu: 'nama_menu', kategori: 'kategori', harga: 'harga', aktif: 'aktif' }
      const sets = []
      const params = []
      for (const [key, column] of Object.entries(columns)) {
        if (patch[key] !== undefined) {
          params.push(patch[key])
          sets.push(`${column} = $${params.length}`)
        }
      }
      params.push(idMenu)
      const { rows } = await pool.query(
        `UPDATE menus SET ${sets.join(', ')}, updated_at = NOW() WHERE id_menu = $${params.length} RETURNING *`,
        params,
      )
      return rows[0] ? toMenu(rows[0]) : null
    },
  }
}

module.exports = { migrate, seed, createMenuRepository }
