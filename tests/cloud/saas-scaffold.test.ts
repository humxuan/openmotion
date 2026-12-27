import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseConfig, resetConfigForTests } from '../../src/infra/config.ts';
import { parseSaasConfig } from '../../src/infra/config.saas.ts';
import { resolveSaasMigrationOptions } from '../../src/db/migrate.ts';
import { getSaasFlags, resolveSaasFlags } from '../../src/saas/flags.ts';

function baseDevEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    WORKER_ROLE: 'api',
    AUTH_MODE: 'dev',
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_BUCKET: 'openmotion',
    ...overrides,
  };
}

test('SaaS flags default off and merge into the application config', () => {
  assert.deepEqual(resolveSaasFlags({}), {
    amr: false,
    opendesignLegacy: false,
    billing: false,
    payments: false,
    agent: false,
    admin: false,
    notifications: false,
    promos: false,
  });
  const defaults = parseSaasConfig({});
  assert.deepEqual(defaults, {
    AMR_ENABLED: false,
    OPENDESIGN_LEGACY_ENABLED: false,
    SAAS_BILLING_ENABLED: false,
    SAAS_PAYMENTS_ENABLED: false,
    SAAS_AGENT_ENABLED: false,
    SAAS_ADMIN_ENABLED: false,
    SAAS_NOTIFICATIONS_ENABLED: false,
    SAAS_PROMOS_ENABLED: false,
    PROVIDER_MOCK_ENABLED: false,
    PROVIDER_ENCRYPTION_KEY_VERSION: 1,
    PROVIDER_KILL_SWITCH: false,
    CREDIT_PLAN_GRANT_ROLLOVER: false,
    AGENT_REFERENCE_INGEST_ENABLED: true,
    SMTP_SECURE: true,
    SMTP_REQUIRE_TLS: true,
    AI_CONTENT_LABELING_ENABLED: true,
    AI_LABEL_VIDEO_WATERMARK: true,
    MODERATION_ENABLED: false,
    MODERATION_FAIL_CLOSED: true,
    OBSERVABILITY_METRICS_ENABLED: false,
  });
  assert.equal(defaults.SITE_NAME, undefined);
  assert.equal(defaults.SITE_ORIGIN, undefined);
  assert.equal(defaults.SITE_SUPPORT_EMAIL, undefined);
  assert.equal(defaults.MEDIA_PUBLIC_ORIGIN, undefined);

  const config = parseConfig(baseDevEnv());
  assert.equal(config.AMR_ENABLED, false);
  assert.equal(config.OPENDESIGN_LEGACY_ENABLED, false);
  assert.equal(config.SAAS_BILLING_ENABLED, false);
  assert.equal(config.SAAS_PAYMENTS_ENABLED, false);
  assert.equal(config.SAAS_AGENT_ENABLED, false);
  assert.equal(config.SAAS_PROMOS_ENABLED, false);
  assert.equal(config.SITE_NAME, undefined);
  assert.equal(config.SITE_ORIGIN, undefined);
});

test('SaaS env accepts explicit opt-in values and rejects invalid input', () => {
  const config = parseConfig(baseDevEnv({
    AMR_ENABLED: 'true',
    OPENDESIGN_LEGACY_ENABLED: '1',
    SAAS_BILLING_ENABLED: 'yes',
    SAAS_PAYMENTS_ENABLED: 'on',
    SAAS_AGENT_ENABLED: 'TRUE',
    SITE_NAME: ' Acme Motion ',
    SITE_ORIGIN: 'https://motion.example.com',
  }));
  assert.equal(config.AMR_ENABLED, true);
  assert.equal(config.OPENDESIGN_LEGACY_ENABLED, true);
  assert.equal(config.SAAS_BILLING_ENABLED, true);
  assert.equal(config.SAAS_PAYMENTS_ENABLED, true);
  assert.equal(config.SAAS_AGENT_ENABLED, true);
  assert.equal(config.SITE_NAME, 'Acme Motion');
  assert.equal(config.SITE_ORIGIN, 'https://motion.example.com');
  assert.deepEqual(resolveSaasFlags({ AMR_ENABLED: '1', SAAS_BILLING_ENABLED: 'on' }), {
    amr: true,
    opendesignLegacy: false,
    billing: true,
    payments: false,
    agent: false,
    admin: false,
    notifications: false,
    promos: false,
  });

  assert.throws(() => parseSaasConfig({ AMR_ENABLED: 'maybe' }), /INVALID_CONFIG \(saas\): AMR_ENABLED/);
  assert.throws(() => parseConfig(baseDevEnv({ OPENDESIGN_LEGACY_ENABLED: 'maybe' })), /INVALID_CONFIG \(saas\)/);
  assert.throws(() => parseSaasConfig({ SITE_ORIGIN: 'not-a-url' }), /INVALID_CONFIG \(saas\)/);
});

test('getSaasFlags reads switches from the cached application config', () => {
  const previous = { ...process.env };
  try {
    Object.assign(process.env, baseDevEnv({ AMR_ENABLED: 'true', SAAS_AGENT_ENABLED: '1', OPENDESIGN_LEGACY_ENABLED: 'false' }));
    resetConfigForTests();
    assert.deepEqual(getSaasFlags(), {
      amr: true,
      opendesignLegacy: false,
      billing: false,
      payments: false,
      agent: true,
      admin: false,
      notifications: false,
      promos: false,
    });
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
    resetConfigForTests();
  }
});

test('SaaS migration sequence activates only when its journal has entries', () => {
  const repoFolder = fileURLToPath(new URL('../../src/db/migrations-saas', import.meta.url));
  assert.deepEqual(resolveSaasMigrationOptions(repoFolder), {
    migrationsFolder: repoFolder,
    migrationsTable: '__drizzle_migrations_saas',
  });

  const root = mkdtempSync(path.join(os.tmpdir(), 'om-saas-migrations-'));
  try {
    assert.equal(resolveSaasMigrationOptions(path.join(root, 'missing')), null);

    const meta = path.join(root, 'meta');
    mkdirSync(meta, { recursive: true });
    const journal = path.join(meta, '_journal.json');
    writeFileSync(journal, JSON.stringify({ version: '7', dialect: 'postgresql', entries: [] }));
    assert.equal(resolveSaasMigrationOptions(root), null);

    writeFileSync(journal, JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: [{ idx: 0, version: '7', when: 1, tag: '0000_billing', breakpoints: true }],
    }));
    assert.deepEqual(resolveSaasMigrationOptions(root), {
      migrationsFolder: root,
      migrationsTable: '__drizzle_migrations_saas',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
