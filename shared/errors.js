'use strict'

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    if (details) this.details = details
  }
}

const badRequest = (message, details) => new HttpError(400, 'VALIDATION_ERROR', message, details)
const unauthorized = (message = 'Token tidak valid atau tidak ada') =>
  new HttpError(401, 'UNAUTHORIZED', message)
const forbidden = (message = 'Role tidak diizinkan') => new HttpError(403, 'FORBIDDEN', message)
const notFound = (message = 'Data tidak ditemukan') => new HttpError(404, 'NOT_FOUND', message)

module.exports = { HttpError, badRequest, unauthorized, forbidden, notFound }
