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

const optionalUrl = z.preprocess(
  value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().url().optional(),
);

const optionalInt = z.preprocess((value) => {
  if (value === '' || value === null || value === undefined) return undefined;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return value;
}, z.number().int().nonnegative().optional());

const optionalString = z.preprocess(
  value => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().optional(),
);

export const saasEnvSchema = z.object({
  // Disables upstream AMR identity / desktop handoff wiring when false.
  AMR_ENABLED: booleanEnv.default(false),
  // Keeps legacy OpenDesign adapter reachable only when explicitly enabled.
  OPENDESIGN_LEGACY_ENABLED: booleanEnv.default(false),
  // Phase gates for SaaS-only surfaces (billing ledger, payments, hosted agent).
  SAAS_BILLING_ENABLED: booleanEnv.default(false),
  SAAS_PAYMENTS_ENABLED: booleanEnv.default(false),
  SAAS_AGENT_ENABLED: booleanEnv.default(false),
  SAAS_ADMIN_ENABLED: booleanEnv.default(false),
  SAAS_NOTIFICATIONS_ENABLED: booleanEnv.default(false),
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

  // ---------------------------------------------------------------------------
  // S2 self-hosted provider gateway (all optional; providers stay unconfigured until set)
  // ---------------------------------------------------------------------------
  // Mock provider is deterministic fixtures for dev/offline tests only; disabled by default.
  PROVIDER_MOCK_ENABLED: booleanEnv.default(false),
  // AES-256-GCM master key (base64, 32 bytes) for provider_credentials; supports rotation.
  PROVIDER_ENCRYPTION_KEY: optionalString,
  PROVIDER_ENCRYPTION_KEY_VERSION: z.preprocess((value) => {
    if (value === '' || value === null || value === undefined) return undefined;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
    return value;
  }, z.number().int().positive().optional()).transform(value => value ?? 1),
  // Previous keys for rotation: comma separated `<version>:<base64>` entries.
  PROVIDER_ENCRYPTION_PREVIOUS_KEYS: optionalString,
  // Comma-separated hostnames allowed as private/self-hosted provider endpoints.
  PROVIDER_ALLOWED_HOSTS: optionalString,
  PROVIDER_DAILY_SPEND_CAP_MINOR: optionalInt,
  PROVIDER_KILL_SWITCH: booleanEnv.default(false),
  MODEL_ROUTES_JSON: optionalString,

  VOLCENGINE_ARK_BASE_URL: optionalUrl,
  VOLCENGINE_ARK_API_KEY: optionalString,
  VOLCENGINE_SPEECH_APP_ID: optionalString,
  VOLCENGINE_SPEECH_ACCESS_TOKEN: optionalString,
  DEEPSEEK_BASE_URL: optionalUrl,
  DEEPSEEK_API_KEY: optionalString,
  ALIYUN_BAILIAN_BASE_URL: optionalUrl,
  ALIYUN_BAILIAN_API_KEY: optionalString,
  MINIMAX_BASE_URL: optionalUrl,
  MINIMAX_API_KEY: optionalString,
  KLING_BASE_URL: optionalUrl,
  KLING_ACCESS_KEY: optionalString,
  KLING_SECRET_KEY: optionalString,
  OPENAI_COMPAT_BASE_URL: optionalUrl,
  OPENAI_COMPAT_API_KEY: optionalString,
  SELF_HOSTED_BASE_URL: optionalUrl,
  SELF_HOSTED_PROVIDER_TOKEN: optionalString,

  // ---------------------------------------------------------------------------
  // S4 billing ledger (all optional; defaults match the blueprint)
  // ---------------------------------------------------------------------------
  BILLING_CURRENCY: optionalString,
  BILLING_GRACE_DAYS: optionalInt,
  BILLING_DEFAULT_PLAN: optionalString,
  CREDIT_MICRO_PER_CREDIT: optionalInt,
  BILLING_TIMEZONE: optionalString,
  BILLING_PRORATION_MODE: optionalString,
  CREDIT_EXPIRY_REMIND_DAYS: optionalString,
  CREDIT_PLAN_GRANT_ROLLOVER: booleanEnv.default(false),

  // ---------------------------------------------------------------------------
  // S5 payments: WeChat Pay APIv3 + Alipay (all optional; routes disabled until configured)
  // ---------------------------------------------------------------------------
  WECHAT_PAY_APP_ID: optionalString,
  WECHAT_PAY_MCH_ID: optionalString,
  WECHAT_PAY_MCH_SERIAL_NO: optionalString,
  WECHAT_PAY_PRIVATE_KEY: optionalString,
  WECHAT_PAY_API_V3_KEY: optionalString,
  WECHAT_PAY_PLATFORM_PUBLIC_KEY: optionalString,
  WECHAT_PAY_PLATFORM_CERTIFICATES: optionalString,
  WECHAT_PAY_PLATFORM_SERIAL: optionalString,
  WECHAT_PAY_NOTIFY_URL: optionalUrl,
  WECHAT_PAY_BASE_URL: optionalUrl,
  ALIPAY_APP_ID: optionalString,
  ALIPAY_GATEWAY_URL: optionalUrl,
  ALIPAY_PRIVATE_KEY: optionalString,
  ALIPAY_PUBLIC_KEY: optionalString,
  ALIPAY_NOTIFY_URL: optionalUrl,
  ALIPAY_RETURN_URL: optionalUrl,
  PAYMENT_ORDER_TTL_MINUTES: optionalInt,

  // ---------------------------------------------------------------------------
  // S3 hosted agent (all optional; worker/API stay disabled until SAAS_AGENT_ENABLED)
  // ---------------------------------------------------------------------------
  AGENT_DEFAULT_MODEL: optionalString,
  AGENT_MAX_STEPS: optionalInt,
  AGENT_MAX_WALL_MS: optionalInt,
  AGENT_STEP_TIMEOUT_MS: optionalInt,
  AGENT_MAX_TOOL_CALLS: optionalInt,
  AGENT_ALLOWED_TOOLS: optionalString,
  AGENT_HOLD_CREDITS: optionalInt,
  AGENT_CONCURRENCY: optionalInt,
  AGENT_API_BASE_URL: optionalUrl,
  // AG-4 reference media ingest in the agent worker (SSRF-safe download, ASR, keyframes)
  AGENT_REFERENCE_INGEST_ENABLED: booleanEnv.default(true),
  AGENT_REFERENCE_MAX_BYTES: optionalInt,
  AGENT_REFERENCE_KEYFRAMES: optionalInt,
  AGENT_REFERENCE_TIMEOUT_MS: optionalInt,
  AGENT_ASR_MODEL: optionalString,
  AGENT_REFERENCE_LANGUAGE: optionalString,
  SERVICE_TOKEN_SECRET: optionalString,
  SERVICE_TOKEN_TTL_SEC: optionalInt,

  // ---------------------------------------------------------------------------
  // S6 operations: admin console, audit, invitations and notifications/email
  // ---------------------------------------------------------------------------
  // Comma-separated user IDs allowed to operate the platform admin console.
  // In AUTH_MODE=dev the dev user is an implicit platform admin when unset.
  PLATFORM_ADMIN_USER_IDS: optionalString,
  INVITATION_TTL_DAYS: optionalInt,
  AUDIT_LOG_RETENTION_DAYS: optionalInt,
  MAIL_PROVIDER: optionalString,
  SMTP_HOST: optionalString,
  SMTP_PORT: optionalInt,
  SMTP_USER: optionalString,
  SMTP_PASS: optionalString,
  SMTP_SECURE: booleanEnv.default(true),
  SMTP_REQUIRE_TLS: booleanEnv.default(true),
  SMTP_FROM: optionalString,
  SMTP_TIMEOUT_MS: optionalInt,
  NOTIFICATION_OUTBOX_BATCH_SIZE: optionalInt,
  NOTIFICATION_OUTBOX_MAX_ATTEMPTS: optionalInt,
  NOTIFICATION_OUTBOX_POLL_MS: optionalInt,
  NOTIFICATION_LOW_CREDITS_THRESHOLD_CREDITS: optionalInt,
  RENEWAL_REMIND_DAYS: optionalInt,

  // ---------------------------------------------------------------------------
  // S6 compliance: moderation, AI content labeling, captcha, observability, privacy
  // ---------------------------------------------------------------------------
  AI_CONTENT_LABELING_ENABLED: booleanEnv.default(true),
  AI_LABEL_TEXT: optionalString,
  AI_LABEL_PRODUCER: optionalString,
  AI_LABEL_VIDEO_WATERMARK: booleanEnv.default(true),
  MODERATION_ENABLED: booleanEnv.default(false),
  MODERATION_PROVIDER: optionalString,
  MODERATION_BLOCKED_TERMS: optionalString,
  MODERATION_HTTP_URL: optionalUrl,
  MODERATION_HTTP_TOKEN: optionalString,
  MODERATION_HTTP_TIMEOUT_MS: optionalInt,
  MODERATION_MAX_HTTP_BYTES: optionalInt,
  MODERATION_FAIL_CLOSED: booleanEnv.default(true),
  CAPTCHA_PROVIDER: optionalString,
  CAPTCHA_SITE_KEY: optionalString,
  CAPTCHA_SECRET: optionalString,
  CAPTCHA_VERIFY_URL: optionalUrl,
  OBSERVABILITY_METRICS_ENABLED: booleanEnv.default(false),
  OBSERVABILITY_METRICS_TOKEN: optionalString,
  OBSERVABILITY_ALERT_WEBHOOK_URL: optionalUrl,
  OBSERVABILITY_ALERT_INTERVAL_MS: optionalInt,
  OBS_ALERT_QUEUE_BACKLOG: optionalInt,
  OBS_ALERT_RENDER_FAILURE_RATE: z.preprocess((value) => {
    if (value === '' || value === null || value === undefined) return undefined;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return value;
  }, z.number().min(0).max(1).optional()),
  OBS_ALERT_PROVIDER_ERROR_RATE: z.preprocess((value) => {
    if (value === '' || value === null || value === undefined) return undefined;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return value;
  }, z.number().min(0).max(1).optional()),
  OBS_ALERT_PAYMENT_ANOMALIES: optionalInt,
  OBS_ALERT_RECONCILE_DIFFS: optionalInt,
  OBS_ALERT_STALE_HOLDS: optionalInt,
  OBS_ALERT_OUTBOX_FAILED: optionalInt,
  OBS_ALERT_MODERATION_FLAGS: optionalInt,
  OBS_ALERT_SPEND_NEAR_CAP: optionalInt,
  SENTRY_DSN: optionalUrl,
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
