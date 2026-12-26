import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as saasSchema from '../db/schema/saas/index.ts';

type SaasDb = NodePgDatabase<typeof saasSchema>;
import { providerCredentials } from '../db/schema/saas/providers.ts';
import type { AppConfig } from '../infra/config.ts';
import { seedProviderDefinitions } from './catalog.ts';
import {
  createSecretBoxFromConfig,
  type ProviderEncryptionSettings,
  ProviderSecretBox,
} from './crypto.ts';
import { defaultProviderBaseUrl, resolveProviderEnvConfig, type ProviderEnvConfig } from './env.ts';

export type ProviderCredentialRow = typeof providerCredentials.$inferSelect;
export type ProviderCredentialScope = 'workspace' | 'platform' | 'environment' | 'none';

export interface ResolvedProviderRuntime {
  readonly provider: string;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly extra: Record<string, unknown>;
  readonly source: 'stored' | 'environment';
  readonly scope: 'workspace' | 'platform' | 'environment';
  readonly keyHint?: string;
}

export interface PublicProviderCredential {
  readonly provider: string;
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly credentialSource: 'stored' | 'environment' | 'none';
  readonly scope: ProviderCredentialScope;
  readonly keyHint?: string;
  readonly baseUrl?: string;
  readonly label?: string;
  readonly updatedAt?: string;
  /** True when this workspace stores its own BYOK credential. */
  readonly byokConfigured: boolean;
  readonly byokKeyHint?: string;
  readonly byokBaseUrl?: string;
  readonly platformConfigured: boolean;
  readonly platformSource: 'stored' | 'environment' | 'none';
}

export interface UpsertProviderCredentialInput {
  apiKey?: string;
  baseUrl?: string | null;
  label?: string | null;
  extra?: Record<string, unknown>;
  enabled?: boolean;
}

export class ProviderCredentialError extends Error {
  readonly code: 'provider_not_found' | 'provider_not_configured' | 'invalid_provider_credential';

  constructor(code: ProviderCredentialError['code'], message: string) {
    super(message);
    this.name = 'ProviderCredentialError';
    this.code = code;
  }
}

const KNOWN_PROVIDERS = new Set(seedProviderDefinitions().map(definition => definition.id));

export function isKnownProviderId(provider: string): boolean {
  return KNOWN_PROVIDERS.has(provider);
}

export function knownProviderIds(): string[] {
  return [...KNOWN_PROVIDERS];
}

function normalizeBaseUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ProviderCredentialError('invalid_provider_credential', 'baseUrl must be a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ProviderCredentialError('invalid_provider_credential', 'baseUrl must use http or https.');
  }
  if (url.username || url.password) {
    throw new ProviderCredentialError('invalid_provider_credential', 'baseUrl must not embed credentials.');
  }
  return url.toString().replace(/\/+$/, '');
}

function extraFromRow(row: Pick<ProviderCredentialRow, 'extra'>): Record<string, unknown> {
  return row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra) ? row.extra : {};
}

export interface ProviderCredentialServiceOptions {
  readonly db?: Database;
  /** Lazy database accessor (used by worker gateways that open their pool on demand). */
  readonly getDb?: () => Database | undefined;
  readonly config?: Partial<Pick<AppConfig,
    | 'VOLCENGINE_ARK_BASE_URL' | 'VOLCENGINE_ARK_API_KEY' | 'VOLCENGINE_SPEECH_APP_ID' | 'VOLCENGINE_SPEECH_ACCESS_TOKEN'
    | 'DEEPSEEK_BASE_URL' | 'DEEPSEEK_API_KEY'
    | 'ALIYUN_BAILIAN_BASE_URL' | 'ALIYUN_BAILIAN_API_KEY'
    | 'MINIMAX_BASE_URL' | 'MINIMAX_API_KEY'
    | 'KLING_BASE_URL' | 'KLING_ACCESS_KEY' | 'KLING_SECRET_KEY'
    | 'OPENAI_COMPAT_BASE_URL' | 'OPENAI_COMPAT_API_KEY'
    | 'SELF_HOSTED_BASE_URL' | 'SELF_HOSTED_PROVIDER_TOKEN'
    | 'PROVIDER_ENCRYPTION_KEY' | 'PROVIDER_ENCRYPTION_KEY_VERSION' | 'PROVIDER_ENCRYPTION_PREVIOUS_KEYS'
  >>;
  readonly secretBox?: ProviderSecretBox;
  readonly encryption?: ProviderEncryptionSettings;
}

/**
 * Credential resolver for the self-hosted gateway.
 *
 * - Platform credentials come from `provider_credentials` (workspace_id NULL) or env.
 * - Tenant BYOK credentials live in `provider_credentials` scoped by workspace_id and
 *   override platform credentials for that workspace.
 * - Public projections only ever expose key hints (last 4 chars) and non-secret base URLs.
 */
export class ProviderCredentialService {
  private readonly dbAccessor?: () => Database | undefined;
  private readonly config: ProviderCredentialServiceOptions['config'];
  private readonly secretBox: ProviderSecretBox;

  constructor(options: ProviderCredentialServiceOptions = {}) {
    this.dbAccessor = options.getDb ?? (() => options.db);
    this.config = options.config ?? {};
    this.secretBox = options.secretBox
      ?? (options.encryption
        ? new ProviderSecretBox(options.encryption)
        : createSecretBoxFromConfig(this.config ?? {}));
  }

  private get db(): Database | undefined {
    return this.dbAccessor?.();
  }

  envConfig(provider: string): ProviderEnvConfig {
    return resolveProviderEnvConfig(provider, this.config ?? {});
  }

  async findRow(workspaceId: string | null, provider: string): Promise<ProviderCredentialRow | undefined> {
    const db = this.db;
    if (!db) return undefined;
    const rows = await (db as unknown as SaasDb)
      .select()
      .from(providerCredentials)
      .where(and(
        workspaceId === null ? isNull(providerCredentials.workspaceId) : eq(providerCredentials.workspaceId, workspaceId),
        eq(providerCredentials.provider, provider),
      ))
      .limit(1);
    return rows[0];
  }

  private runtimeFromRow(row: ProviderCredentialRow, scope: 'workspace' | 'platform'): ResolvedProviderRuntime {
    const env = this.envConfig(row.provider);
    const apiKey = this.secretBox.decrypt(row.secretCiphertext, row.secretKeyVersion);
    const baseUrl = row.baseUrl?.trim()
      || env.baseUrl
      || defaultProviderBaseUrl(row.provider)
      || '';
    return {
      provider: row.provider,
      apiKey,
      baseUrl,
      extra: { ...(env.extra ?? {}), ...extraFromRow(row) },
      source: 'stored',
      scope,
      ...(row.keyHint ? { keyHint: row.keyHint } : {}),
    };
  }

  private runtimeFromEnv(provider: string): ResolvedProviderRuntime | undefined {
    const env = this.envConfig(provider);
    if (provider === 'self-hosted') {
      if (!env.baseUrl) return undefined;
      return {
        provider,
        apiKey: env.apiKey ?? '',
        baseUrl: env.baseUrl,
        extra: env.extra ?? {},
        source: 'environment',
        scope: 'environment',
      };
    }
    if (!env.apiKey) return undefined;
    const baseUrl = env.baseUrl || defaultProviderBaseUrl(provider) || '';
    if (!baseUrl) return undefined;
    return {
      provider,
      apiKey: env.apiKey,
      baseUrl,
      extra: env.extra ?? {},
      source: 'environment',
      scope: 'environment',
    };
  }

  /**
   * Resolve the runtime credential for a provider in a workspace:
   * workspace BYOK -> platform stored -> environment.
   */
  async resolveRuntime(workspaceId: string | null | undefined, provider: string): Promise<ResolvedProviderRuntime | undefined> {
    if (!isKnownProviderId(provider)) return undefined;
    if (this.db && workspaceId) {
      const workspaceRow = await this.findRow(workspaceId, provider);
      if (workspaceRow?.enabled) return this.runtimeFromRow(workspaceRow, 'workspace');
    }
    if (this.db) {
      const platformRow = await this.findRow(null, provider);
      if (platformRow?.enabled) return this.runtimeFromRow(platformRow, 'platform');
    }
    return this.runtimeFromEnv(provider);
  }

  async listPublic(workspaceId: string | null, providers: readonly string[] = knownProviderIds()): Promise<PublicProviderCredential[]> {
    const currentDb = this.db;
    const saasDb = currentDb as unknown as SaasDb | undefined;
    const rows = saasDb && providers.length > 0
      ? await saasDb
          .select()
          .from(providerCredentials)
          .where(inArray(providerCredentials.provider, [...providers]))
      : [];
    const workspaceRows = new Map<string, ProviderCredentialRow>();
    const platformRows = new Map<string, ProviderCredentialRow>();
    for (const row of rows) {
      if (row.workspaceId === null) platformRows.set(row.provider, row);
      else if (workspaceId && row.workspaceId === workspaceId) workspaceRows.set(row.provider, row);
    }

    return providers.map((provider) => {
      const workspaceRow = workspaceRows.get(provider);
      const platformRow = platformRows.get(provider);
      const env = this.envConfig(provider);
      const envConfigured = provider === 'self-hosted' ? Boolean(env.baseUrl) : Boolean(env.apiKey);

      const platformConfigured = Boolean(platformRow?.enabled) || envConfigured;
      const platformSource: PublicProviderCredential['platformSource'] = platformRow?.enabled
        ? 'stored'
        : envConfigured
          ? 'environment'
          : 'none';
      const byokConfigured = Boolean(workspaceRow);
      const effectiveWorkspace = Boolean(workspaceRow?.enabled);
      const configured = effectiveWorkspace || platformConfigured;
      const scope: ProviderCredentialScope = effectiveWorkspace
        ? 'workspace'
        : platformRow?.enabled
          ? 'platform'
          : envConfigured
            ? 'environment'
            : 'none';

      const envBaseUrl = env.baseUrl || defaultProviderBaseUrl(provider);
      return {
        provider,
        configured,
        enabled: effectiveWorkspace || Boolean(platformRow?.enabled) || envConfigured,
        credentialSource: scope === 'none' ? 'none' : scope === 'environment' ? 'environment' : 'stored',
        scope,
        ...(effectiveWorkspace && workspaceRow?.keyHint
          ? { keyHint: workspaceRow.keyHint }
          : platformRow?.keyHint && platformRow.enabled
            ? { keyHint: platformRow.keyHint }
            : {}),
        ...(effectiveWorkspace && workspaceRow?.baseUrl
          ? { baseUrl: workspaceRow.baseUrl }
          : platformRow?.enabled && platformRow.baseUrl
            ? { baseUrl: platformRow.baseUrl }
            : envBaseUrl
              ? { baseUrl: envBaseUrl }
              : {}),
        ...(effectiveWorkspace && workspaceRow?.label ? { label: workspaceRow.label } : {}),
        ...(effectiveWorkspace && workspaceRow?.updatedAt ? { updatedAt: workspaceRow.updatedAt.toISOString() } : {}),
        byokConfigured,
        ...(workspaceRow?.keyHint ? { byokKeyHint: workspaceRow.keyHint } : {}),
        ...(workspaceRow?.baseUrl ? { byokBaseUrl: workspaceRow.baseUrl } : {}),
        platformConfigured,
        platformSource,
      };
    });
  }

  async upsert(
    scope: { workspaceId: string | null },
    provider: string,
    input: UpsertProviderCredentialInput,
    actorUserId?: string | null,
  ): Promise<PublicProviderCredential> {
    if (!isKnownProviderId(provider)) {
      throw new ProviderCredentialError('provider_not_found', `Provider '${provider}' is not supported by this deployment.`);
    }
    const db = this.db;
    if (!db) {
      throw new ProviderCredentialError('provider_not_configured', 'Database is not available for storing provider credentials.');
    }
    const existing = await this.findRow(scope.workspaceId, provider);
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!existing && !apiKey && provider !== 'self-hosted') {
      throw new ProviderCredentialError('invalid_provider_credential', 'apiKey is required to store a provider credential.');
    }
    const baseUrl = input.baseUrl === undefined ? existing?.baseUrl ?? null : normalizeBaseUrl(input.baseUrl);
    let ciphertext = existing?.secretCiphertext;
    let keyVersion = existing?.secretKeyVersion ?? 1;
    let keyHint = existing?.keyHint ?? null;
    if (apiKey || (!existing && provider === 'self-hosted')) {
      const encrypted = this.secretBox.encrypt(apiKey);
      ciphertext = encrypted.ciphertext;
      keyVersion = encrypted.keyVersion;
      keyHint = apiKey ? encrypted.hint : null;
    }
    if (!ciphertext) {
      throw new ProviderCredentialError('invalid_provider_credential', 'Provider secret is missing.');
    }
    const now = new Date();
    if (existing) {
      // Drizzle's schema typing is scoped to upstream tables; SaaS tables live in a separate schema.
      await (db as any)
        .update(providerCredentials)
        .set({
          ...(input.label !== undefined ? { label: input.label?.trim() || null } : {}),
          baseUrl,
          secretCiphertext: ciphertext,
          secretKeyVersion: keyVersion,
          keyHint,
          ...(input.extra !== undefined ? { extra: input.extra } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          updatedAt: now,
        })
        .where(eq(providerCredentials.id, existing.id));
    } else {
      await (db as any).insert(providerCredentials).values({
        workspaceId: scope.workspaceId,
        provider,
        label: input.label?.trim() || null,
        baseUrl,
        secretCiphertext: ciphertext,
        secretKeyVersion: keyVersion,
        keyHint,
        extra: input.extra ?? {},
        enabled: input.enabled ?? true,
        ...(actorUserId ? { createdBy: actorUserId } : {}),
      });
    }
    const list = await this.listPublic(scope.workspaceId, [provider]);
    return list[0];
  }

  async remove(scope: { workspaceId: string | null }, provider: string): Promise<boolean> {
    const db = this.db;
    if (!db) return false;
    const existing = await this.findRow(scope.workspaceId, provider);
    if (!existing) return false;
    await (db as any).delete(providerCredentials).where(eq(providerCredentials.id, existing.id));
    return true;
  }
}
