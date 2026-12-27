import { getConfig } from '../infra/config.ts';
import { parseSaasConfig, type SaasConfig } from '../infra/config.saas.ts';

/**
 * Typed SaaS feature switches. Defaults are all off so the fork behaves like a
 * self-hosted deployment until a phase explicitly turns a switch on through the
 * environment.
 */
export interface SaasFlags {
  readonly amr: boolean;
  readonly opendesignLegacy: boolean;
  readonly billing: boolean;
  readonly payments: boolean;
  readonly agent: boolean;
  readonly admin: boolean;
  readonly notifications: boolean;
  readonly promos: boolean;
}

function toSaasFlags(config: SaasConfig): SaasFlags {
  return {
    amr: config.AMR_ENABLED,
    opendesignLegacy: config.OPENDESIGN_LEGACY_ENABLED,
    billing: config.SAAS_BILLING_ENABLED,
    payments: config.SAAS_PAYMENTS_ENABLED,
    agent: config.SAAS_AGENT_ENABLED,
    admin: config.SAAS_ADMIN_ENABLED,
    notifications: config.SAAS_NOTIFICATIONS_ENABLED,
    promos: config.SAAS_PROMOS_ENABLED,
  };
}

/** Resolve flags straight from an env object (no full config requirements). */
export function resolveSaasFlags(env: NodeJS.ProcessEnv = process.env): SaasFlags {
  return toSaasFlags(parseSaasConfig(env));
}

/** Resolve flags from the cached application config. */
export function getSaasFlags(): SaasFlags {
  return toSaasFlags(getConfig());
}
