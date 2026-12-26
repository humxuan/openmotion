import type { AppConfig } from '../../infra/config.ts';
import { BillingError } from '../errors.ts';
import { AlipayProvider, type AlipayConfig } from './alipay.ts';
import { WechatPayProvider, type WechatPayConfig } from './wechat-pay.ts';
import type { PaymentProvider, PaymentProviderId } from './types.ts';

export interface PaymentProviderRegistryOptions {
  enabled?: boolean;
  wechat?: WechatPayConfig | null;
  alipay?: AlipayConfig | null;
}

export class PaymentProviderRegistry {
  readonly enabled: boolean;
  private readonly providers = new Map<PaymentProviderId, PaymentProvider>();

  constructor(options: PaymentProviderRegistryOptions = {}) {
    this.enabled = options.enabled !== false;
    if (!this.enabled) return;
    if (options.wechat) {
      try {
        this.providers.set('wechat', new WechatPayProvider(options.wechat));
      } catch {
        // Provider stays unavailable; config errors are not exposed to callers.
      }
    }
    if (options.alipay) {
      try {
        this.providers.set('alipay', new AlipayProvider(options.alipay));
      } catch {
        // Provider stays unavailable.
      }
    }
  }

  register(provider: PaymentProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(id: string): PaymentProvider | undefined {
    if (!this.enabled) return undefined;
    return this.providers.get(id as PaymentProviderId);
  }

  require(id: string): PaymentProvider {
    if (!this.enabled) {
      throw new BillingError('payment_provider_error', 'Payments are disabled (SAAS_PAYMENTS_ENABLED=false).', 503);
    }
    const provider = this.providers.get(id as PaymentProviderId);
    if (!provider) {
      throw new BillingError('payment_provider_error', `Payment provider '${id}' is not configured.`, 503);
    }
    return provider;
  }

  list(): PaymentProvider[] {
    if (!this.enabled) return [];
    return [...this.providers.values()];
  }
}

function parseCertificates(raw: string | undefined): Record<string, string> | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const out: Record<string, string> = {};
    for (const [serial, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) out[serial] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Build the provider registry from SaaS env config. Providers stay optional. */
export function createPaymentProviderRegistryFromConfig(
  config: Partial<AppConfig>,
  options: { fetchImpl?: typeof fetch; now?: () => Date } = {},
): PaymentProviderRegistry {
  const enabled = Boolean(config.SAAS_PAYMENTS_ENABLED);
  if (!enabled) return new PaymentProviderRegistry({ enabled: false });
  const certificates = parseCertificates(config.WECHAT_PAY_PLATFORM_CERTIFICATES);
  const wechat: WechatPayConfig | null =
    config.WECHAT_PAY_APP_ID && config.WECHAT_PAY_MCH_ID && config.WECHAT_PAY_MCH_SERIAL_NO
    && config.WECHAT_PAY_PRIVATE_KEY && config.WECHAT_PAY_API_V3_KEY && config.WECHAT_PAY_NOTIFY_URL
    && (config.WECHAT_PAY_PLATFORM_PUBLIC_KEY || certificates)
      ? {
          appId: config.WECHAT_PAY_APP_ID,
          mchId: config.WECHAT_PAY_MCH_ID,
          mchSerialNo: config.WECHAT_PAY_MCH_SERIAL_NO,
          privateKey: config.WECHAT_PAY_PRIVATE_KEY,
          apiV3Key: config.WECHAT_PAY_API_V3_KEY,
          notifyUrl: config.WECHAT_PAY_NOTIFY_URL,
          ...(config.WECHAT_PAY_PLATFORM_PUBLIC_KEY ? { platformPublicKey: config.WECHAT_PAY_PLATFORM_PUBLIC_KEY } : {}),
          ...(certificates ? { platformCertificates: certificates } : {}),
          ...(config.WECHAT_PAY_PLATFORM_SERIAL ? { platformSerial: config.WECHAT_PAY_PLATFORM_SERIAL } : {}),
          ...(config.WECHAT_PAY_BASE_URL ? { baseUrl: config.WECHAT_PAY_BASE_URL } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.now ? { now: options.now } : {}),
        }
      : null;
  const alipay: AlipayConfig | null =
    config.ALIPAY_APP_ID && config.ALIPAY_PRIVATE_KEY && config.ALIPAY_PUBLIC_KEY && config.ALIPAY_NOTIFY_URL
      ? {
          appId: config.ALIPAY_APP_ID,
          privateKey: config.ALIPAY_PRIVATE_KEY,
          alipayPublicKey: config.ALIPAY_PUBLIC_KEY,
          notifyUrl: config.ALIPAY_NOTIFY_URL,
          ...(config.ALIPAY_GATEWAY_URL ? { gatewayUrl: config.ALIPAY_GATEWAY_URL } : {}),
          ...(config.ALIPAY_RETURN_URL ? { returnUrl: config.ALIPAY_RETURN_URL } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.now ? { now: options.now } : {}),
        }
      : null;
  return new PaymentProviderRegistry({ enabled: true, wechat, alipay });
}
