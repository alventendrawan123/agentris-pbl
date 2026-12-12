'use strict'
const { mergeItems, buildSaleLines } = require('../../src/pricing')

const menus = [
  { idMenu: 'M001', namaMenu: 'Soto ayam', harga: 10000, aktif: true },
  { idMenu: 'M012', namaMenu: 'Teh es', harga: 3000, aktif: true },
  { idMenu: 'M016', namaMenu: 'Donat keju', harga: 7000, aktif: false },
]

describe('pricing', () => {
  test('item dengan idMenu sama digabung', () => {
    expect(mergeItems([{ idMenu: 'M001', jumlah: 1 }, { idMenu: 'M012', jumlah: 2 }, { idMenu: 'M001', jumlah: 2 }])).toEqual([
      { idMenu: 'M001', jumlah: 3 },
      { idMenu: 'M012', jumlah: 2 },
    ])
  })

  test('subtotal & total dihitung dari harga katalog (snapshot)', () => {
    const { lines, totalTransaksi } = buildSaleLines([{ idMenu: 'M001', jumlah: 2 }, { idMenu: 'M012', jumlah: 3 }], menus)
    expect(lines).toEqual([
      { idMenu: 'M001', namaMenu: 'Soto ayam', jumlah: 2, hargaSatuan: 10000, subtotal: 20000 },
      { idMenu: 'M012', namaMenu: 'Teh es', jumlah: 3, hargaSatuan: 3000, subtotal: 9000 },
    ])
    expect(totalTransaksi).toBe(29000)
  })

  test('menu tidak dikenal -> 422 MENU_NOT_FOUND', () => {
    expect(() => buildSaleLines([{ idMenu: 'M999', jumlah: 1 }], menus)).toThrow(
      expect.objectContaining({ status: 422, code: 'MENU_NOT_FOUND' }),
    )
  })

  test('menu nonaktif -> 422 MENU_INACTIVE', () => {
    expect(() => buildSaleLines([{ idMenu: 'M016', jumlah: 1 }], menus)).toThrow(
      expect.objectContaining({ status: 422, code: 'MENU_INACTIVE' }),
    )
  })
})
