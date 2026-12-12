'use strict'
const { createSaleRecordedConsumer, decideFailureAction, parseEvent } = require('../../src/consumer')

const logger = { info() {}, warn() {}, error() {} }
const validEvent = {
  eventId: '2f1f0a3c-6a8b-4c47-9d0e-0b8e3a0f9c11',
  eventType: 'sale.recorded',
  eventVersion: 1,
  occurredAt: '2026-12-12T08:00:00.000Z',
  data: {
    idTransaksi: 'PJ-000001',
    tanggal: '2026-12-12',
    namaPembeli: 'GoFood',
    totalTransaksi: 26000,
    sumberHarga: 'catalog',
    items: [{ idMenu: 'M001', namaMenu: 'Soto ayam', jumlah: 2, hargaSatuan: 10000, subtotal: 20000 }],
  },
}

const message = (payload, headers = {}) => ({
  content: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
  properties: { headers, messageId: 'm-1', contentType: 'application/json' },
})

const fakeChannel = () => ({ ack: jest.fn(), nack: jest.fn(), sendToQueue: jest.fn() })

describe('decideFailureAction', () => {
  test.each([
    [0, 3, 'retry'],
    [2, 3, 'retry'],
    [3, 3, 'dead-letter'],
    [5, 3, 'dead-letter'],
  ])('retryCount=%i max=%i -> %s', (count, max, expected) => {
    expect(decideFailureAction(count, max)).toBe(expected)
  })
})

describe('parseEvent (validasi kontrak JSON Schema)', () => {
  test('event valid lolos', () => expect(parseEvent(Buffer.from(JSON.stringify(validEvent)))).toEqual(validEvent))
  test('event tanpa eventId ditolak', () => {
    const { eventId, ...rest } = validEvent
    expect(eventId).toBeDefined()
    expect(() => parseEvent(Buffer.from(JSON.stringify(rest)))).toThrow(/eventId/)
  })
  test('payload bukan JSON ditolak', () => expect(() => parseEvent(Buffer.from('{oops'))).toThrow(/bukan JSON/))
})

describe('handle message', () => {
  test('event valid -> diproyeksikan lalu ack', async () => {
    const repo = { applySaleRecorded: jest.fn().mockResolvedValue('applied') }
    const consumer = createSaleRecordedConsumer({ repo, logger })
    const ch = fakeChannel()
    await consumer.handle(ch, message(validEvent))
    expect(repo.applySaleRecorded).toHaveBeenCalledWith(validEvent)
    expect(ch.ack).toHaveBeenCalledTimes(1)
    expect(ch.sendToQueue).not.toHaveBeenCalled()
  })

  test('gagal pertama kali -> dikirim ke retry queue dengan x-retry-count=1', async () => {
    const repo = { applySaleRecorded: jest.fn().mockRejectedValue(new Error('db down')) }
    const consumer = createSaleRecordedConsumer({ repo, logger, maxRetries: 3 })
    const ch = fakeChannel()
    await consumer.handle(ch, message(validEvent))
    expect(ch.sendToQueue).toHaveBeenCalledWith(
      'report.sale-recorded.retry',
      expect.any(Buffer),
      expect.objectContaining({ headers: expect.objectContaining({ 'x-retry-count': 1, 'x-last-error': 'db down' }) }),
    )
    expect(ch.ack).toHaveBeenCalledTimes(1)
    expect(ch.nack).not.toHaveBeenCalled()
  })

  test('jatah retry habis -> nack tanpa requeue (masuk DLQ)', async () => {
    const repo = { applySaleRecorded: jest.fn() }
    const consumer = createSaleRecordedConsumer({ repo, logger, maxRetries: 3 })
    const ch = fakeChannel()
    await consumer.handle(ch, message('bukan-json', { 'x-retry-count': 3 }))
    expect(ch.nack).toHaveBeenCalledWith(expect.anything(), false, false)
    expect(ch.ack).not.toHaveBeenCalled()
    expect(repo.applySaleRecorded).not.toHaveBeenCalled()
  })
})
