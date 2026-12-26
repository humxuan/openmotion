import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OPENDESIGN_CONSOLE_URL,
  DEFAULT_OPENDESIGN_ORIGIN,
  deriveOpenDesignConsoleUrlFromOrigin,
  deriveOpenDesignOriginFromHostname,
  deriveOpenDesignPricingOrigin,
} from '../../shared/opendesign-urls.ts';
import { parseConfig } from '../../src/infra/config.ts';

const baseDevEnv = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/openmotion',
  REDIS_URL: 'redis://127.0.0.1:6379',
  AUTH_MODE: 'dev',
  MODEL_GATEWAY_MODE: 'mock',
  ...overrides,
});

test('deriveOpenDesignOriginFromHostname returns the neutral self-hosted fallback', () => {
  for (const host of ['apps.open-design.ai', 'open-design.ai', 'openmotion.example.net', 'localhost', '127.0.0.1', '', undefined]) {
    assert.equal(deriveOpenDesignOriginFromHostname(host), DEFAULT_OPENDESIGN_ORIGIN);
  }
});

test('deriveOpenDesignConsoleUrlFromOrigin and deriveOpenDesignPricingOrigin derive from own origins', () => {
  assert.equal(deriveOpenDesignConsoleUrlFromOrigin('https://motion.example.net'), 'https://motion.example.net/settings/subscription');
  assert.equal(deriveOpenDesignConsoleUrlFromOrigin('http://127.0.0.1:4173'), 'http://127.0.0.1:4173/settings/subscription');
  assert.equal(deriveOpenDesignConsoleUrlFromOrigin('not-a-url'), DEFAULT_OPENDESIGN_CONSOLE_URL);

  assert.equal(
    deriveOpenDesignPricingOrigin({
      pricingUrl: 'https://pricing.example.net/pricing',
      consoleUrl: 'https://motion.example.net/settings/subscription',
      currentOrigin: 'https://other.net',
    }),
    'https://pricing.example.net',
  );
  assert.equal(
    deriveOpenDesignPricingOrigin({
      consoleUrl: 'https://motion.example.net/settings/subscription',
      currentOrigin: 'https://other.net',
    }),
    'https://motion.example.net',
  );
  assert.equal(
    deriveOpenDesignPricingOrigin({ currentOrigin: 'https://motion.example.net/dashboard' }),
    'https://motion.example.net',
  );
  assert.equal(deriveOpenDesignPricingOrigin({}), DEFAULT_OPENDESIGN_ORIGIN);
});

test('parseConfig derives OPENDESIGN_CONSOLE_URL from APP_PUBLIC_ORIGIN unless explicitly overridden', () => {
  // Default loopback APP_PUBLIC_ORIGIN -> local console path on that origin
  assert.equal(parseConfig(baseDevEnv()).OPENDESIGN_CONSOLE_URL, 'http://127.0.0.1:4173/settings/subscription');

  // Any deployment origin derives its own local subscription page
  assert.equal(
    parseConfig(baseDevEnv({ APP_PUBLIC_ORIGIN: 'https://motion.example.net' })).OPENDESIGN_CONSOLE_URL,
    'https://motion.example.net/settings/subscription',
  );

  // Explicit OPENDESIGN_CONSOLE_URL override always wins
  assert.equal(
    parseConfig(
      baseDevEnv({
        APP_PUBLIC_ORIGIN: 'https://motion.example.net',
        OPENDESIGN_CONSOLE_URL: 'https://custom-console.example.org/cloud',
      }),
    ).OPENDESIGN_CONSOLE_URL,
    'https://custom-console.example.org/cloud',
  );
});
