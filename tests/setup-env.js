'use strict'
process.env.NODE_ENV = 'test'
process.env.LOG_SILENT = process.env.LOG_SILENT || 'true'
process.env.VALIDATE_RESPONSES = 'true' // test juga memeriksa respons sesuai kontrak OpenAPI
