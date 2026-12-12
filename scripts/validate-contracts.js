'use strict'
// Validasi kontrak (contract-first) sebelum test/build: OpenAPI 3 + JSON Schema event.
const path = require('node:path')
const SwaggerParser = require('@apidevtools/swagger-parser')
const Ajv = require('ajv')
const addFormats = require('ajv-formats')

const root = path.resolve(__dirname, '../contracts')
const specs = ['catalog-service', 'sales-service', 'report-service'].map((s) => path.join(root, `${s}.openapi.yaml`))

;(async () => {
  let failed = false
  for (const file of specs) {
    try {
      const api = await SwaggerParser.validate(file)
      const ops = Object.values(api.paths).reduce((n, p) => n + Object.keys(p).filter((k) => k !== 'parameters').length, 0)
      console.log(`OK   ${path.basename(file)} — ${api.info.title} v${api.info.version}, ${ops} operasi`)
    } catch (err) {
      failed = true
      console.error(`FAIL ${path.basename(file)}: ${err.message}`)
    }
  }
  try {
    const ajv = new Ajv({ strict: true })
    addFormats(ajv)
    ajv.compile(require(path.join(root, 'events/sale-recorded.schema.json')))
    console.log('OK   events/sale-recorded.schema.json — JSON Schema valid')
  } catch (err) {
    failed = true
    console.error(`FAIL events/sale-recorded.schema.json: ${err.message}`)
  }
  process.exit(failed ? 1 : 0)
})()
