#!/usr/bin/env node
// S0 placeholder golden smoke for self-hosted SaaS deployments.
// Later sessions extend this script with login, billing and provider checks instead of
// creating parallel smoke harnesses.
//
// Usage: node scripts/saas-smoke.mjs [--base-url http://127.0.0.1:4173]
// Env: SAAS_SMOKE_BASE_URL, SAAS_SMOKE_TOKEN (optional Bearer token), SAAS_SMOKE_TIMEOUT_MS
import assert from 'node:assert/strict';

const argv = process.argv.slice(2);
let baseArg;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--base-url') {
    baseArg = argv[index + 1];
    index += 1;
  } else if (!arg.startsWith('--')) {
    baseArg = arg;
  }
}

const baseUrl = (baseArg ?? process.env.SAAS_SMOKE_BASE_URL ?? process.env.APP_PUBLIC_ORIGIN ?? 'http://127.0.0.1:4173')
  .replace(/\/+$/, '');
const token = process.env.SAAS_SMOKE_TOKEN ?? '';
const timeoutMs = Number.parseInt(process.env.SAAS_SMOKE_TIMEOUT_MS ?? '10000', 10);

async function fetchJson(path) {
  const url = `${baseUrl}${path}`;
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { url, status: response.status, ok: response.ok, body };
}

const checks = [];

async function check(name, path, validate) {
  try {
    const result = await fetchJson(path);
    if (!result.ok) {
      const detail = typeof result.body === 'string' ? result.body.slice(0, 200) : JSON.stringify(result.body);
      throw new Error(`HTTP ${result.status}: ${detail}`);
    }
    validate?.(result.body);
    checks.push({ name, url: result.url, ok: true });
    console.log(`PASS ${name} ${result.url}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({ name, url: `${baseUrl}${path}`, ok: false, error: message });
    console.error(`FAIL ${name} ${baseUrl}${path}: ${message}`);
  }
}

await check('health live', '/api/health/live', body => {
  assert.equal(body?.ok, true, 'health.live.ok must be true');
  assert.equal(typeof body?.status, 'string', 'health.live.status must be a string');
});

await check('models status', '/motion-api/models/status', body => {
  assert.ok(body && typeof body === 'object' && !Array.isArray(body), 'models status must be a JSON object');
});

const failed = checks.filter(entry => !entry.ok);
if (failed.length > 0) {
  console.error(`${failed.length}/${checks.length} SaaS smoke checks failed against ${baseUrl}`);
  process.exitCode = 1;
} else {
  console.log(`SaaS smoke checks passed against ${baseUrl} (${checks.length}/${checks.length})`);
}
