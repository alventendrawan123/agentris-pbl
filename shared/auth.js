'use strict'
// JWT (HS256). Token diterbitkan sales-service (POST /auth/login) dan diverifikasi
// mandiri oleh setiap service memakai secret yang sama (dari .env, bukan hard-code).
const jwt = require('jsonwebtoken')
const { unauthorized, forbidden } = require('./errors')

const ISSUER = 'agentris-sales-service'
const AUDIENCE = 'agentris-api'

function assertSecret(secret) {
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET wajib diisi minimal 32 karakter (lihat .env.example)')
  }
}

function signAccessToken(user, { secret, expiresInSeconds = 900 }) {
  assertSecret(secret)
  return jwt.sign({ role: user.role, nama: user.nama }, secret, {
    algorithm: 'HS256',
    subject: String(user.id),
    issuer: ISSUER,
    audience: AUDIENCE,
    expiresIn: expiresInSeconds,
  })
}

function verifyAccessToken(token, secret) {
  return jwt.verify(token, secret, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE })
}

// Middleware: semua path wajib Bearer token kecuali publicPaths.
function authenticate({ secret, publicPaths = [] }) {
  assertSecret(secret)
  const open = new Set(publicPaths)
  return (req, res, next) => {
    if (open.has(req.path)) return next()
    const header = req.get('authorization') || ''
    const [scheme, token] = header.split(' ')
    if (scheme !== 'Bearer' || !token) return next(unauthorized('Header Authorization Bearer wajib ada'))
    try {
      const payload = verifyAccessToken(token, secret)
      req.user = { id: payload.sub, role: payload.role, nama: payload.nama }
      // Diteruskan apa adanya saat memanggil service lain (token propagation).
      req.authorizationHeader = header
      return next()
    } catch (err) {
      const message = err.name === 'TokenExpiredError' ? 'Token kedaluwarsa' : 'Token tidak valid'
      return next(unauthorized(message))
    }
  }
}

function requireRole(...roles) {
  return (req, res, next) => (roles.includes(req.user?.role) ? next() : next(forbidden()))
}

module.exports = { signAccessToken, verifyAccessToken, authenticate, requireRole, ISSUER, AUDIENCE }
