'use strict'
const { HttpError } = require('@agentris/shared')

// Gabungkan baris dengan idMenu sama: [{M001,1},{M001,2}] -> [{M001,3}]
function mergeItems(items) {
  const map = new Map()
  for (const { idMenu, jumlah } of items) {
    map.set(idMenu, (map.get(idMenu) || 0) + jumlah)
  }
  return [...map.entries()].map(([idMenu, jumlah]) => ({ idMenu, jumlah }))
}

// Hitung nota dari harga katalog (atau cache). Harga & nama di-snapshot ke nota
// supaya perubahan harga menu nanti tidak mengubah laporan historis (sama dengan capstone).
function buildSaleLines(items, menus) {
  const byId = new Map(menus.map((m) => [m.idMenu, m]))
  const merged = mergeItems(items)

  const unknown = merged.filter((i) => !byId.has(i.idMenu)).map((i) => i.idMenu)
  if (unknown.length) {
    throw new HttpError(422, 'MENU_NOT_FOUND', `Menu tidak dikenal: ${unknown.join(', ')}`)
  }
  const inactive = merged.filter((i) => byId.get(i.idMenu).aktif === false).map((i) => i.idMenu)
  if (inactive.length) {
    throw new HttpError(422, 'MENU_INACTIVE', `Menu tidak aktif: ${inactive.join(', ')}`)
  }

  const lines = merged.map(({ idMenu, jumlah }) => {
    const menu = byId.get(idMenu)
    return {
      idMenu,
      namaMenu: menu.namaMenu,
      jumlah,
      hargaSatuan: menu.harga,
      subtotal: menu.harga * jumlah,
    }
  })
  const totalTransaksi = lines.reduce((sum, l) => sum + l.subtotal, 0)
  return { lines, totalTransaksi }
}

module.exports = { mergeItems, buildSaleLines }
