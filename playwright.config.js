'use strict';

const { defineConfig } = require('@playwright/test');

const bypass = ['127.0.0.1', 'localhost'];
const currentNoProxy = process.env.NO_PROXY || process.env.no_proxy || '';
const mergedNoProxy = [...new Set([...currentNoProxy.split(',').map((s) => s.trim()).filter(Boolean), ...bypass])].join(',');
process.env.NO_PROXY = mergedNoProxy;
process.env.no_proxy = mergedNoProxy;

module.exports = defineConfig({
  testDir: './test/e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:43199',
    headless: true,
    viewport: { width: 1280, height: 800 }
  },
  webServer: {
    command: 'node server.js',
    url: 'http://127.0.0.1:43199/health/live',
    reuseExistingServer: false,
    timeout: 20_000,
    env: {
      PORT: '43199',
      NODE_ENV: 'test',
      TOMTOM_API_KEY: '',
      ALLOW_KEYLESS_START: 'true',
      TRUST_PROXY: '0'
    }
  }
});
