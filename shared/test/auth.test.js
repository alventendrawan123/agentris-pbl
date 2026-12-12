'use strict'
const jwt = require('jsonwebtoken')
const { signAccessToken, verifyAccessToken, authenticate, requireRole } = require('../auth')

const SECRET = 'x'.repeat(40)
const user = { id: 'U001', nama: 'Pak Tris', role: 'owner' }

function runMiddleware(mw, req) {
  const fullReq = { path: '/sales', get: (h) => req.headers[h.toLowerCase()], ...req }
  return new Promise((resolve) => {
    mw(fullReq, {}, (err) => resolve({ err, req: fullReq }))
  })
}

describe('JWT', () => {
  test('token yang diterbitkan bisa diverifikasi dan berisi role', () => {
    const token = signAccessToken(user, { secret: SECRET, expiresInSeconds: 60 })
    const payload = verifyAccessToken(token, SECRET)
    expect(payload.sub).toBe('U001')
    expect(payload.role).toBe('owner')
    expect(payload.iss).toBe('agentris-sales-service')
  })

  test('secret pendek ditolak saat startup', () => {
    expect(() => signAccessToken(user, { secret: 'pendek' })).toThrow(/minimal 32/)
  })

  test('middleware: tanpa header -> 401', async () => {
    const { err } = await runMiddleware(authenticate({ secret: SECRET }), { headers: {} })
    expect(err.status).toBe(401)
  })

  test('middleware: token kedaluwarsa -> 401 "Token kedaluwarsa"', async () => {
    const token = jwt.sign({ role: 'owner' }, SECRET, {
      subject: 'U001',
      issuer: 'agentris-sales-service',
      audience: 'agentris-api',
      expiresIn: -10,
    })
    const { err } = await runMiddleware(authenticate({ secret: SECRET }), { headers: { authorization: `Bearer ${token}` } })
    expect(err.status).toBe(401)
    expect(err.message).toBe('Token kedaluwarsa')
  })

  test('middleware: audience lain ditolak', async () => {
    const token = jwt.sign({ role: 'owner' }, SECRET, { subject: 'U001', issuer: 'agentris-sales-service', audience: 'lain' })
    const { err } = await runMiddleware(authenticate({ secret: SECRET }), { headers: { authorization: `Bearer ${token}` } })
    expect(err.status).toBe(401)
  })

  test('middleware: token valid mengisi req.user', async () => {
    const token = signAccessToken(user, { secret: SECRET })
    const { err, req } = await runMiddleware(authenticate({ secret: SECRET }), { headers: { authorization: `Bearer ${token}` } })
    expect(err).toBeUndefined()
    expect(req.user).toEqual({ id: 'U001', role: 'owner', nama: 'Pak Tris' })
  })

  test('middleware: public path dilewati tanpa token', async () => {
    const mw = authenticate({ secret: SECRET, publicPaths: ['/auth/login'] })
    const result = await new Promise((resolve) => mw({ path: '/auth/login', get: () => undefined }, {}, resolve))
    expect(result).toBeUndefined()
  })

  test('requireRole menolak role lain dengan 403', () => {
    const next = jest.fn()
    requireRole('owner')({ user: { role: 'kasir' } }, {}, next)
    expect(next.mock.calls[0][0].status).toBe(403)
  })
})
