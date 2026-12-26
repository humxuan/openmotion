import { createHash, X509Certificate } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { BillingError } from '../errors.ts';
import { parseWechatBillCsv } from './bill-parser.ts';
import {
  buildWechatAuthorization, randomNonce, rsaSignSha256Base64, verifyWechatSignature,
} from './signature.ts';
import { parseWechatNotify } from './wechat-notify.ts';
import {
  normalizePem,
  type CreatePaymentInput, type CreatedPayment, type NotifyAck, type PaymentNotifyEvent,
  type PaymentProvider, type PaymentProviderId, type PaymentQueryResult, type ProviderBillRow,
  type RawNotifyRequest, type RefundRequest, type RefundResult,
} from './types.ts';

export interface WechatPayConfig {
  appId: string;
  mchId: string;
  mchSerialNo: string;
  /** Merchant API private key PEM. */
  privateKey: string;
  /** 32-byte APIv3 key used for callback resource decryption. */
  apiV3Key: string;
  /** Platform public key PEM or platform certificate PEM. */
  platformPublicKey?: string;
  /** Serial -> platform certificate PEM map for rotation / certificate mode. */
  platformCertificates?: Record<string, string>;
  platformSerial?: string;
  notifyUrl: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function formatRfc3339China(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60_000);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}

function publicKeyFromCertOrPem(value: string): string {
  const trimmed = normalizePem(value).trim();
  if (trimmed.includes('BEGIN CERTIFICATE')) {
    return new X509Certificate(trimmed).publicKey.export({ type: 'spki', format: 'pem' }).toString();
  }
  return trimmed;
}

function sanitizeGatewayMessage(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * WeChat Pay APIv3 direct-merchant provider (Native / JSAPI / H5, query, close,
 * refund and bill download). Requests are signed with the merchant RSA key; callbacks
 * are verified with the platform key/certificate and decrypted with the APIv3 key.
 */
export class WechatPayProvider implements PaymentProvider {
  readonly id: PaymentProviderId = 'wechat';
  private readonly config: WechatPayConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(config: WechatPayConfig) {
    if (!config.appId || !config.mchId || !config.mchSerialNo || !config.privateKey || !config.apiV3Key || !config.notifyUrl) {
      throw new BillingError('payment_provider_error', 'WeChat Pay is not fully configured.', 503);
    }
    if (!config.platformPublicKey && !config.platformCertificates) {
      throw new BillingError('payment_provider_error', 'WeChat Pay platform public key or certificates are required.', 503);
    }
    this.config = config;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.baseUrl = (config.baseUrl ?? 'https://api.mch.weixin.qq.com').replace(/\/+$/, '');
  }

  private now(): Date {
    return this.config.now?.() ?? new Date();
  }

  private async request<T>(
    method: string,
    pathWithQuery: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const bodyText = body ? JSON.stringify(body) : '';
    const timestamp = String(Math.floor(this.now().getTime() / 1000));
    const authorization = buildWechatAuthorization({
      method,
      pathWithQuery,
      body: bodyText,
      mchId: this.config.mchId,
      serialNo: this.config.mchSerialNo,
      privateKeyPem: this.config.privateKey,
      timestamp,
      nonce: randomNonce(16),
    });
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathWithQuery}`, {
        method,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: authorization,
          'User-Agent': 'OpenMotion-Payments/1.0',
        },
        ...(bodyText ? { body: bodyText } : {}),
      });
    } catch {
      throw new BillingError('payment_provider_error', 'WeChat Pay request failed: network error.', 502);
    }
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    if (!response.ok) {
      const code = typeof parsed.code === 'string' ? parsed.code : `HTTP_${response.status}`;
      const message = typeof parsed.message === 'string' ? sanitizeGatewayMessage(parsed.message) : '';
      throw new BillingError(
        'payment_provider_error',
        `WeChat Pay request failed (${code}${message ? `: ${message}` : ''}).`,
        502,
      );
    }
    return parsed as T;
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    if (input.amountMinor <= 0) {
      throw new BillingError('invalid_billing_argument', 'Payment amount must be positive.');
    }
    const baseBody = {
      appid: this.config.appId,
      mchid: this.config.mchId,
      description: input.subject.slice(0, 127),
      out_trade_no: input.outTradeNo,
      time_expire: formatRfc3339China(input.expiresAt),
      notify_url: this.config.notifyUrl,
      amount: { total: input.amountMinor, currency: 'CNY' },
    };
    if (input.scene === 'native') {
      const response = await this.request<{ code_url?: string }>('POST', '/v3/pay/transactions/native', baseBody);
      if (!response.code_url) {
        throw new BillingError('payment_provider_error', 'WeChat Pay native order response is missing code_url.', 502);
      }
      return { mode: 'qr', qrCode: response.code_url };
    }
    if (input.scene === 'jsapi') {
      const openId = input.clientMeta?.openId;
      if (!openId) {
        throw new BillingError('invalid_billing_argument', 'WeChat Pay JSAPI requires clientMeta.openId.');
      }
      const response = await this.request<{ prepay_id?: string }>('POST', '/v3/pay/transactions/jsapi', {
        ...baseBody,
        payer: { openid: openId },
      });
      if (!response.prepay_id) {
        throw new BillingError('payment_provider_error', 'WeChat Pay JSAPI response is missing prepay_id.', 502);
      }
      const timeStamp = String(Math.floor(this.now().getTime() / 1000));
      const nonceStr = randomNonce(16);
      const packageValue = `prepay_id=${response.prepay_id}`;
      const paySign = rsaSignSha256Base64(
        `${this.config.appId}\n${timeStamp}\n${nonceStr}\n${packageValue}\n`,
        this.config.privateKey,
      );
      return {
        mode: 'jsapi_params',
        jsapiParams: {
          appId: this.config.appId,
          timeStamp,
          nonceStr,
          package: packageValue,
          signType: 'RSA',
          paySign,
        },
      };
    }
    if (input.scene === 'h5') {
      const response = await this.request<{ h5_url?: string }>('POST', '/v3/pay/transactions/h5', {
        ...baseBody,
        scene_info: {
          payer_client_ip: input.clientMeta?.clientIp ?? '127.0.0.1',
          h5_info: { type: 'Wap' },
        },
      });
      if (!response.h5_url) {
        throw new BillingError('payment_provider_error', 'WeChat Pay H5 response is missing h5_url.', 502);
      }
      return { mode: 'redirect', redirectUrl: response.h5_url };
    }
    throw new BillingError('invalid_billing_argument', `WeChat Pay does not support scene '${input.scene}'.`);
  }

  async query(outTradeNo: string): Promise<PaymentQueryResult> {
    const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(this.config.mchId)}`;
    const response = await this.request<{
      trade_state?: string;
      transaction_id?: string;
      success_time?: string;
      amount?: { total?: number };
    }>('GET', path);
    const state = response.trade_state;
    if (state === 'SUCCESS') {
      return {
        status: 'paid',
        ...(response.transaction_id ? { providerTradeNo: response.transaction_id } : {}),
        ...(typeof response.amount?.total === 'number' ? { paidAmountMinor: response.amount.total } : {}),
        ...(response.success_time ? { paidAt: new Date(response.success_time) } : {}),
      };
    }
    if (state === 'REFUND') return { status: 'refunded', ...(response.transaction_id ? { providerTradeNo: response.transaction_id } : {}) };
    if (state === 'CLOSED' || state === 'REVOKED' || state === 'PAYERROR') return { status: 'closed' };
    return { status: 'pending' };
  }

  async close(outTradeNo: string): Promise<void> {
    await this.request('POST', `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}/close`, {
      mchid: this.config.mchId,
    });
  }

  async refund(input: RefundRequest): Promise<RefundResult> {
    const response = await this.request<{ refund_id?: string; status?: string }>('POST', '/v3/refund/domestic/refunds', {
      out_trade_no: input.outTradeNo,
      out_refund_no: input.outRefundNo,
      reason: input.reason.slice(0, 80),
      amount: { refund: input.amountMinor, total: input.totalMinor, currency: 'CNY' },
    });
    return this.mapRefundStatus(response.status, response.refund_id);
  }

  async queryRefund(outRefundNo: string): Promise<RefundResult> {
    const response = await this.request<{ refund_id?: string; status?: string }>(
      'GET',
      `/v3/refund/domestic/refunds/${encodeURIComponent(outRefundNo)}`,
    );
    return this.mapRefundStatus(response.status, response.refund_id);
  }

  private mapRefundStatus(status: string | undefined, refundId: string | undefined): RefundResult {
    const base = refundId ? { providerRefundId: refundId } : {};
    if (status === 'SUCCESS') return { status: 'success', ...base };
    if (status === 'PROCESSING') return { status: 'processing', ...base };
    return { status: 'failed', failureReason: status ?? 'unknown' };
  }

  private resolvePlatformPublicKey(serial: string | undefined): string {
    const { platformPublicKey, platformCertificates, platformSerial } = this.config;
    if (platformCertificates) {
      if (serial && platformCertificates[serial]) return publicKeyFromCertOrPem(platformCertificates[serial]);
      if (platformSerial && platformSerial !== serial) {
        throw new BillingError('payment_verification_failed', 'WeChat Pay notification serial is not trusted.');
      }
      if (!platformPublicKey) {
        throw new BillingError('payment_verification_failed', 'WeChat Pay platform certificate serial is unknown.');
      }
    }
    if (!platformPublicKey) {
      throw new BillingError('payment_verification_failed', 'WeChat Pay platform public key is not configured.');
    }
    return publicKeyFromCertOrPem(platformPublicKey);
  }

  async verifyNotify(raw: RawNotifyRequest): Promise<PaymentNotifyEvent> {
    const headers = Object.fromEntries(
      Object.entries(raw.headers).map(([key, value]) => [key.toLowerCase(), value]),
    );
    const signature = headers['wechatpay-signature'];
    const timestamp = headers['wechatpay-timestamp'];
    const nonce = headers['wechatpay-nonce'];
    const serial = headers['wechatpay-serial'];
    if (!signature || !timestamp || !nonce) {
      throw new BillingError('payment_verification_failed', 'WeChat Pay notification headers are missing.');
    }
    const publicKey = this.resolvePlatformPublicKey(serial);
    const valid = verifyWechatSignature({
      timestamp,
      nonce,
      body: raw.body,
      signature,
      publicKeyPem: publicKey,
      now: this.now(),
    });
    if (!valid) {
      throw new BillingError('payment_verification_failed', 'WeChat Pay notification signature verification failed.');
    }
    return parseWechatNotify({
      body: raw.body,
      apiV3Key: this.config.apiV3Key,
      mchId: this.config.mchId,
      appId: this.config.appId,
    });
  }

  ackNotify(ok: boolean): NotifyAck {
    if (ok) {
      return {
        status: 200,
        body: JSON.stringify({ code: 'SUCCESS', message: '成功' }),
        contentType: 'application/json',
      };
    }
    return {
      status: 500,
      body: JSON.stringify({ code: 'FAIL', message: '失败' }),
      contentType: 'application/json',
    };
  }

  async fetchBill(billDate: string): Promise<ProviderBillRow[]> {
    const meta = await this.request<{ download_url?: string; hash_type?: string; hash_value?: string }>(
      'GET',
      `/v3/bill/tradebill?bill_date=${encodeURIComponent(billDate)}&bill_type=ALL`,
    );
    if (!meta.download_url) {
      throw new BillingError('payment_provider_error', 'WeChat Pay bill response is missing download_url.', 502);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(meta.download_url, { method: 'GET' });
    } catch {
      throw new BillingError('payment_provider_error', 'WeChat Pay bill download failed.', 502);
    }
    if (!response.ok) {
      throw new BillingError('payment_provider_error', `WeChat Pay bill download failed (HTTP ${response.status}).`, 502);
    }
    let bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      try {
        bytes = gunzipSync(bytes);
      } catch {
        // keep raw bytes
      }
    }
    if (meta.hash_value) {
      const algorithm = (meta.hash_type ?? 'SHA1').toUpperCase() === 'SHA256' ? 'sha256' : 'sha1';
      const digest = createHash(algorithm).update(bytes).digest('hex');
      if (digest.toLowerCase() !== meta.hash_value.toLowerCase()) {
        throw new BillingError('payment_provider_error', 'WeChat Pay bill hash verification failed.', 502);
      }
    }
    return parseWechatBillCsv(bytes.toString('utf8'));
  }
}
