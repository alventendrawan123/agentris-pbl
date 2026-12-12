'use strict'
const { withTransaction } = require('@agentris/shared')

async function migrate(pool) {
  await pool.query(`
    -- Kunci idempotensi: satu eventId hanya boleh diproses sekali.
    CREATE TABLE IF NOT EXISTS processed_events (
      event_id     UUID        PRIMARY KEY,
      id_transaksi VARCHAR(20) NOT NULL,
      processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS laporan_harian (
      tanggal          DATE        NOT NULL,
      nama_pembeli     VARCHAR(30) NOT NULL,
      total_pemasukan  BIGINT      NOT NULL DEFAULT 0,
      jumlah_transaksi INTEGER     NOT NULL DEFAULT 0,
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tanggal, nama_pembeli)
    );
    CREATE TABLE IF NOT EXISTS laporan_menu_harian (
      tanggal       DATE         NOT NULL,
      id_menu       VARCHAR(10)  NOT NULL,
      nama_menu     VARCHAR(100) NOT NULL,
      jumlah_terjual INTEGER     NOT NULL DEFAULT 0,
      pendapatan    BIGINT       NOT NULL DEFAULT 0,
      PRIMARY KEY (tanggal, id_menu)
    );
  `)
}

function createReportRepository(pool) {
  return {
    // Proyeksi event -> read model, atomik bersama penanda processed_events.
    async applySaleRecorded(event) {
      return withTransaction(pool, async (client) => {
        const { rowCount } = await client.query(
          'INSERT INTO processed_events (event_id, id_transaksi) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING',
          [event.eventId, event.data.idTransaksi],
        )
        if (rowCount === 0) return 'duplicate'

        const { tanggal, namaPembeli, totalTransaksi, items } = event.data
        await client.query(
          `INSERT INTO laporan_harian (tanggal, nama_pembeli, total_pemasukan, jumlah_transaksi)
           VALUES ($1, $2, $3, 1)
           ON CONFLICT (tanggal, nama_pembeli) DO UPDATE SET
             total_pemasukan = laporan_harian.total_pemasukan + EXCLUDED.total_pemasukan,
             jumlah_transaksi = laporan_harian.jumlah_transaksi + 1,
             updated_at = NOW()`,
          [tanggal, namaPembeli, totalTransaksi],
        )
        for (const item of items) {
          await client.query(
            `INSERT INTO laporan_menu_harian (tanggal, id_menu, nama_menu, jumlah_terjual, pendapatan)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (tanggal, id_menu) DO UPDATE SET
               nama_menu = EXCLUDED.nama_menu,
               jumlah_terjual = laporan_menu_harian.jumlah_terjual + EXCLUDED.jumlah_terjual,
               pendapatan = laporan_menu_harian.pendapatan + EXCLUDED.pendapatan`,
            [tanggal, item.idMenu, item.namaMenu, item.jumlah, item.subtotal],
          )
        }
        return 'applied'
      })
    },

    async getDailyReport(tanggal) {
      const { rows: channels } = await pool.query(
        `SELECT nama_pembeli, total_pemasukan, jumlah_transaksi, updated_at
         FROM laporan_harian WHERE tanggal = $1 ORDER BY total_pemasukan DESC`,
        [tanggal],
      )
      const { rows: menus } = await pool.query(
        `SELECT id_menu, nama_menu, jumlah_terjual, pendapatan FROM laporan_menu_harian
         WHERE tanggal = $1 ORDER BY jumlah_terjual DESC, pendapatan DESC LIMIT 10`,
        [tanggal],
      )
      const totalPemasukan = channels.reduce((s, c) => s + c.total_pemasukan, 0)
      const jumlahTransaksi = channels.reduce((s, c) => s + c.jumlah_transaksi, 0)
      const lastUpdate = channels.reduce((max, c) => (!max || c.updated_at > max ? c.updated_at : max), null)
      return {
        tanggal,
        totalPemasukan,
        jumlahTransaksi,
        rataRataPerNota: jumlahTransaksi ? Math.round(totalPemasukan / jumlahTransaksi) : 0,
        perKanal: channels.map((c) => ({
          namaPembeli: c.nama_pembeli,
          totalPemasukan: c.total_pemasukan,
          jumlahTransaksi: c.jumlah_transaksi,
        })),
        menuTerlaris: menus.map((m) => ({
          idMenu: m.id_menu,
          namaMenu: m.nama_menu,
          jumlahTerjual: m.jumlah_terjual,
          pendapatan: m.pendapatan,
        })),
        diperbaruiPada: lastUpdate ? lastUpdate.toISOString() : null,
      }
    },
  }
}

module.exports = { migrate, createReportRepository }
