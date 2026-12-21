'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const port = 18787;
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production' },
    stdio: 'ignore'
  });
  let browser;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (server.exitCode !== null) throw new Error('Application process exited before health check.');
      try {
        const response = await fetch(base + '/health');
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(ready, true, 'container application should become healthy');

    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage();
    await page.goto(base + '/admin', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.locator('#login').waitFor({ state: 'visible', timeout: 5000 });
    assert.match(await page.title(), /خنج پرواز/);
    process.stdout.write('container smoke passed: /health, /admin, Chromium launch\n');
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }
}

main().catch(error => {
  process.stderr.write((error && error.message) || 'container smoke failed');
  process.stderr.write('\n');
  process.exitCode = 1;
});
