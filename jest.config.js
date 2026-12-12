'use strict'
module.exports = {
  projects: [
    {
      displayName: 'unit',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/services/**/test/unit/**/*.test.js', '<rootDir>/shared/test/**/*.test.js'],
      setupFiles: ['<rootDir>/tests/setup-env.js'],
    },
    {
      displayName: 'integration',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/tests/integration/**/*.test.js'],
      setupFiles: ['<rootDir>/tests/setup-env.js'],
      // timeout 60 dtk diset lewat jest.setTimeout() di file test (testTimeout per project diabaikan Jest)
    },
  ],
  collectCoverageFrom: ['services/*/src/**/*.js', 'shared/**/*.js', '!shared/tracing.js', '!**/index.js'],
  coverageReporters: ['text-summary', 'lcov'],
}
