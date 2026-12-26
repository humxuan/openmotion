import type { AppConfig } from '../infra/config.ts';
import { seedProviderDefinitions } from './catalog.ts';

export interface ProviderEnvConfig {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly extra?: Record<string, unknown>;
  readonly envKeyName?: string;
}

const DEFAULT_BASE_URLS: Readonly<Record<string, string>> = Object.fromEntries(
  seedProviderDefinitions().map(definition => [definition.id, definition.baseUrl]).filter(([, url]) => Boolean(url)),
);

export function defaultProviderBaseUrl(provider: string): string | undefined {
  return DEFAULT_BASE_URLS[provider];
}

/**
 * Reads deployment-level provider credentials from environment variables.
 * Returns an empty object when the provider is not configured in this deployment.
 */
export function resolveProviderEnvConfig(
  provider: string,
  config: Partial<Pick<AppConfig,
    | 'VOLCENGINE_ARK_BASE_URL' | 'VOLCENGINE_ARK_API_KEY' | 'VOLCENGINE_SPEECH_APP_ID' | 'VOLCENGINE_SPEECH_ACCESS_TOKEN'
    | 'DEEPSEEK_BASE_URL' | 'DEEPSEEK_API_KEY'
    | 'ALIYUN_BAILIAN_BASE_URL' | 'ALIYUN_BAILIAN_API_KEY'
    | 'MINIMAX_BASE_URL' | 'MINIMAX_API_KEY'
    | 'KLING_BASE_URL' | 'KLING_ACCESS_KEY' | 'KLING_SECRET_KEY'
    | 'OPENAI_COMPAT_BASE_URL' | 'OPENAI_COMPAT_API_KEY'
    | 'SELF_HOSTED_BASE_URL' | 'SELF_HOSTED_PROVIDER_TOKEN'
  >>,
): ProviderEnvConfig {
  const pick = (value: string | undefined) => (value && value.trim() ? value.trim() : undefined);
  switch (provider) {
    case 'volcengine': {
      const apiKey = pick(config.VOLCENGINE_ARK_API_KEY);
      const baseUrl = pick(config.VOLCENGINE_ARK_BASE_URL) ?? defaultProviderBaseUrl(provider);
      const extra: Record<string, unknown> = {};
      if (pick(config.VOLCENGINE_SPEECH_APP_ID)) extra.speechAppId = pick(config.VOLCENGINE_SPEECH_APP_ID);
      if (pick(config.VOLCENGINE_SPEECH_ACCESS_TOKEN)) extra.speechAccessToken = pick(config.VOLCENGINE_SPEECH_ACCESS_TOKEN);
      return apiKey ? { apiKey, ...(baseUrl ? { baseUrl } : {}), extra, envKeyName: 'VOLCENGINE_ARK_API_KEY' } : {};
    }
    case 'deepseek': {
      const apiKey = pick(config.DEEPSEEK_API_KEY);
      const baseUrl = pick(config.DEEPSEEK_BASE_URL) ?? defaultProviderBaseUrl(provider);
      return apiKey ? { apiKey, ...(baseUrl ? { baseUrl } : {}), extra: {}, envKeyName: 'DEEPSEEK_API_KEY' } : {};
    }
    case 'aliyun': {
      const apiKey = pick(config.ALIYUN_BAILIAN_API_KEY);
      const baseUrl = pick(config.ALIYUN_BAILIAN_BASE_URL) ?? defaultProviderBaseUrl(provider);
      return apiKey ? { apiKey, ...(baseUrl ? { baseUrl } : {}), extra: {}, envKeyName: 'ALIYUN_BAILIAN_API_KEY' } : {};
    }
    case 'minimax': {
      const apiKey = pick(config.MINIMAX_API_KEY);
      const baseUrl = pick(config.MINIMAX_BASE_URL) ?? defaultProviderBaseUrl(provider);
      return apiKey ? { apiKey, ...(baseUrl ? { baseUrl } : {}), extra: {}, envKeyName: 'MINIMAX_API_KEY' } : {};
    }
    case 'kling': {
      const accessKey = pick(config.KLING_ACCESS_KEY);
      const secretKey = pick(config.KLING_SECRET_KEY);
      const baseUrl = pick(config.KLING_BASE_URL) ?? defaultProviderBaseUrl(provider);
      return accessKey && secretKey
        ? {
            apiKey: accessKey,
            ...(baseUrl ? { baseUrl } : {}),
            extra: { secretKey },
            envKeyName: 'KLING_ACCESS_KEY',
          }
        : {};
    }
    case 'openai-compatible': {
      const baseUrl = pick(config.OPENAI_COMPAT_BASE_URL);
      const apiKey = pick(config.OPENAI_COMPAT_API_KEY);
      return baseUrl && apiKey
        ? { apiKey, baseUrl, extra: {}, envKeyName: 'OPENAI_COMPAT_API_KEY' }
        : {};
    }
    case 'self-hosted': {
      const baseUrl = pick(config.SELF_HOSTED_BASE_URL);
      const apiKey = pick(config.SELF_HOSTED_PROVIDER_TOKEN);
      return baseUrl
        ? { ...(apiKey ? { apiKey } : {}), baseUrl, extra: {}, envKeyName: 'SELF_HOSTED_PROVIDER_TOKEN' }
        : {};
    }
    default:
      return {};
  }
}

export function isProviderConfiguredWithEnv(provider: string, env: ProviderEnvConfig): boolean {
  if (provider === 'self-hosted') return Boolean(env.baseUrl);
  return Boolean(env.apiKey);
}
