import { z } from 'zod';

/**
 * Fork-only (SaaS) environment, parsed separately from the upstream config schema so
 * upstream migrations keep a small, stable merge point. Every switch defaults to the
 * upstream-compatible "off" state; feature phases flip them explicitly.
 */
const booleanEnv = z.preprocess((value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(normalized)) return false;
  }
  return value;
}, z.boolean());

export const saasEnvSchema = z.object({
  // Disables upstream AMR identity / desktop handoff wiring when false.
  AMR_ENABLED: booleanEnv.default(false),
  // Keeps legacy OpenDesign adapter reachable only when explicitly enabled.
  OPENDESIGN_LEGACY_ENABLED: booleanEnv.default(false),
  // Phase gates for SaaS-only surfaces (billing ledger, payments, hosted agent).
  SAAS_BILLING_ENABLED: booleanEnv.default(false),
  SAAS_PAYMENTS_ENABLED: booleanEnv.default(false),
  SAAS_AGENT_ENABLED: booleanEnv.default(false),
  // Studio promotion / campaign / upgrade surfaces stay hidden unless explicitly enabled.
  SAAS_PROMOS_ENABLED: booleanEnv.default(false),
  // Self-hosted brand placeholders consumed by later phases (never required now).
  SITE_NAME: z.string().trim().min(1).optional(),
  SITE_ORIGIN: z.string().url().optional(),
  SITE_SUPPORT_EMAIL: z.string().trim().min(3).optional(),
  // Public origin for self-hosted template/media assets (empty = derive from APP_PUBLIC_ORIGIN/S3).
  MEDIA_PUBLIC_ORIGIN: z.string().url().optional(),
  // Public origin serving content-addressed CMS files (empty = same origin as the app).
  CMS_PUBLIC_ORIGIN: z.string().url().optional(),
});

export type SaasConfig = z.infer<typeof saasEnvSchema>;

export function parseSaasConfig(env: NodeJS.ProcessEnv = process.env): SaasConfig {
  const parsed = saasEnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`INVALID_CONFIG (saas): ${details}`);
  }
  return parsed.data;
}
