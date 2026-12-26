import { BillingError } from '../errors.ts';
import { parseAlipayBillCsv, decodeBillCsvBytes, extractCsvFromZip } from './bill-parser.ts';
import { parseAlipayNotifyForm, verifyAlipayNotify } from './alipay-notify.ts';
import {
  extractAlipayResponseNode, rsaVerifySha256Base64, signAlipayParams,
} from './signature.ts';
import {
  formatChinaTime, minorFromYuan, normalizePem, yuanStringFromMinor,
  type CreatePaymentInput, type CreatedPayment, type NotifyAck, type PaymentNotifyEvent,
  type PaymentProvider, type PaymentProviderId, type PaymentQueryResult, type ProviderBillRow,
  type RawNotifyRequest, type RefundRequest, type RefundResult,
} from './types.ts';

export interface AlipayConfig {
  appId: string;
  privateKey: string;
  alipayPublicKey: string;
  notifyUrl: string;
  returnUrl?: string;
  gatewayUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

interface AlipayNode {
  code?: string;
  msg?: string;
  sub_code?: string;
  sub_msg?: string;
  [key: string]: unknown;
}

function sanitizeGatewayMessage(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Alipay OpenAPI provider (page/wap/precreate orders, query, close, refund,
 * RSA2 notify verification and trade bill download).
 */
export class AlipayProvider implements PaymentProvider {
  readonly id: PaymentProviderId = 'alipay';
  private readonly config: AlipayConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly gatewayUrl: string;

  constructor(config: AlipayConfig) {
    if (!config.appId || !config.privateKey || !config.alipayPublicKey || !config.notifyUrl) {
      throw new BillingError('payment_provider_error', 'Alipay is not fully configured.', 503);
    }
    if (config.alipayPublicKey && !normalizePem(config.alipayPublicKey).trim()) {
      throw new BillingError('payment_provider_error', 'Alipay public key is invalid.', 503);
    }
    this.config = config;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.gatewayUrl = config.gatewayUrl ?? 'https://openapi.alipay.com/gateway.do';
  }

  private now(): Date {
    return this.config.now?.() ?? new Date();
  }

  private buildRequestParams(
    method: string,
    bizContent: Record<string, unknown>,
    extra: Record<string, string | undefined> = {},
  ): Record<string, string> {
    const params: Record<string, string | undefined> = {
      app_id: this.config.appId,
      method,
      format: 'JSON',
      charset: 'utf-8',
      sign_type: 'RSA2',
      timestamp: formatChinaTime(this.now()),
      version: '1.0',
      biz_content: JSON.stringify(bizContent),
      notify_url: this.config.notifyUrl,
      ...(extra.return_url || this.config.returnUrl ? { return_url: extra.return_url ?? this.config.returnUrl } : {}),
      ...extra,
    };
    return signAlipayParams(params, this.config.privateKey, ['sign', 'sign_type']);
  }

  private async requestNode(
    method: string,
    bizContent: Record<string, unknown>,
    extra: Record<string, string | undefined> = {},
  ): Promise<AlipayNode> {
    const signed = this.buildRequestParams(method, bizContent, extra);
    const body = new URLSearchParams(signed).toString();
    let response: Response;
    try {
      response = await this.fetchImpl(this.gatewayUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          Accept: 'application/json',
          'User-Agent': 'OpenMotion-Payments/1.0',
        },
        body,
      });
    } catch {
      throw new BillingError('payment_provider_error', 'Alipay request failed: network error.', 502);
    }
    const raw = await response.text();
    if (!response.ok) {
      throw new BillingError('payment_provider_error', `Alipay request failed (HTTP ${response.status}).`, 502);
    }
    let envelope: { sign?: string };
    try {
      envelope = JSON.parse(raw) as { sign?: string };
    } catch {
      throw new BillingError('payment_provider_error', 'Alipay response is not valid JSON.', 502);
    }
    const nodeRaw = extractAlipayResponseNode(raw, method);
    if (!nodeRaw) {
      throw new BillingError('payment_provider_error', 'Alipay response node is missing.', 502);
    }
    if (!envelope.sign || !rsaVerifySha256Base64(nodeRaw, envelope.sign, this.config.alipayPublicKey)) {
      throw new BillingError('payment_provider_error', 'Alipay response signature verification failed.', 502);
    }
    try {
      return JSON.parse(nodeRaw) as AlipayNode;
    } catch {
      throw new BillingError('payment_provider_error', 'Alipay response node is malformed.', 502);
    }
  }

  private assertBusinessSuccess(node: AlipayNode, action: string): void {
    if (node.code === '10000') return;
    const detail = sanitizeGatewayMessage(node.sub_msg ?? node.msg);
    throw new BillingError(
      'payment_provider_error',
      `Alipay ${action} failed (${sanitizeGatewayMessage(node.sub_code ?? node.code) || 'UNKNOWN'}${detail ? `: ${detail}` : ''}).`,
      502,
    );
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    if (input.amountMinor <= 0) {
      throw new BillingError('invalid_billing_argument', 'Payment amount must be positive.');
    }
    const totalAmount = yuanStringFromMinor(input.amountMinor);
    const timeExpire = formatChinaTime(input.expiresAt);
    if (input.scene === 'page' || input.scene === 'wap' || input.scene === 'h5') {
      const method = input.scene === 'page' ? 'alipay.trade.page.pay' : 'alipay.trade.wap.pay';
      const productCode = input.scene === 'page' ? 'FAST_INSTANT_TRADE_PAY' : 'QUICK_WAP_WAY';
      const biz: Record<string, unknown> = {
        out_trade_no: input.outTradeNo,
        total_amount: totalAmount,
        subject: input.subject.slice(0, 256),
        product_code: productCode,
        time_expire: timeExpire,
      };
      if (input.scene !== 'page') {
        biz.quit_url = input.clientMeta?.returnUrl ?? this.config.returnUrl ?? this.config.notifyUrl;
      }
      const signed = this.buildRequestParams(method, biz, {
        ...(input.clientMeta?.returnUrl ? { return_url: input.clientMeta.returnUrl } : {}),
      });
      return {
        mode: 'redirect',
        redirectUrl: `${this.gatewayUrl}?${new URLSearchParams(signed).toString()}`,
      };
    }
    if (input.scene === 'native') {
      const node = await this.requestNode('alipay.trade.precreate', {
        out_trade_no: input.outTradeNo,
        total_amount: totalAmount,
        subject: input.subject.slice(0, 256),
        time_expire: timeExpire,
      });
      this.assertBusinessSuccess(node, 'precreate');
      if (typeof node.qr_code !== 'string' || !node.qr_code) {
        throw new BillingError('payment_provider_error', 'Alipay precreate response is missing qr_code.', 502);
      }
      return { mode: 'qr', qrCode: node.qr_code };
    }
    if (input.scene === 'jsapi') {
      const buyerId = input.clientMeta?.buyerId;
      const buyerOpenId = input.clientMeta?.buyerOpenId;
      if (!buyerId && !buyerOpenId) {
        throw new BillingError('invalid_billing_argument', 'Alipay JSAPI requires clientMeta.buyerId.');
      }
      const node = await this.requestNode('alipay.trade.create', {
        out_trade_no: input.outTradeNo,
        total_amount: totalAmount,
        subject: input.subject.slice(0, 256),
        time_expire: timeExpire,
        ...(buyerId ? { buyer_id: buyerId } : { buyer_open_id: buyerOpenId }),
      });
      this.assertBusinessSuccess(node, 'create');
      if (typeof node.trade_no !== 'string' || !node.trade_no) {
        throw new BillingError('payment_provider_error', 'Alipay trade.create response is missing trade_no.', 502);
      }
      return { mode: 'jsapi_params', jsapiParams: { tradeNo: node.trade_no, appId: this.config.appId } };
    }
    throw new BillingError('invalid_billing_argument', `Alipay does not support scene '${input.scene}'.`);
  }

  async query(outTradeNo: string): Promise<PaymentQueryResult> {
    const node = await this.requestNode('alipay.trade.query', { out_trade_no: outTradeNo });
    if (node.code !== '10000') {
      if (node.sub_code === 'ACQ.TRADE_NOT_EXIST') return { status: 'pending' };
      this.assertBusinessSuccess(node, 'query');
    }
    const status = typeof node.trade_status === 'string' ? node.trade_status : '';
    const providerTradeNo = typeof node.trade_no === 'string' ? node.trade_no : undefined;
    if (status === 'TRADE_SUCCESS' || status === 'TRADE_FINISHED') {
      const amount = typeof node.total_amount === 'string' || typeof node.total_amount === 'number'
        ? minorFromYuan(node.total_amount)
        : null;
      const paidAtRaw = typeof node.gmt_payment === 'string' ? node.gmt_payment : undefined;
      const paidAt = paidAtRaw ? new Date(paidAtRaw.replace(' ', 'T') + '+08:00') : undefined;
      return {
        status: 'paid',
        ...(providerTradeNo ? { providerTradeNo } : {}),
        ...(amount !== null ? { paidAmountMinor: amount } : {}),
        ...(paidAt && !Number.isNaN(paidAt.getTime()) ? { paidAt } : {}),
      };
    }
    if (status === 'TRADE_CLOSED') return { status: 'closed', ...(providerTradeNo ? { providerTradeNo } : {}) };
    return { status: 'pending', ...(providerTradeNo ? { providerTradeNo } : {}) };
  }

  async close(outTradeNo: string): Promise<void> {
    const node = await this.requestNode('alipay.trade.close', { out_trade_no: outTradeNo });
    if (node.code === '10000' || node.sub_code === 'ACQ.TRADE_NOT_EXIST') return;
    this.assertBusinessSuccess(node, 'close');
  }

  async refund(input: RefundRequest): Promise<RefundResult> {
    const node = await this.requestNode('alipay.trade.refund', {
      out_trade_no: input.outTradeNo,
      refund_amount: yuanStringFromMinor(input.amountMinor),
      out_request_no: input.outRefundNo,
      refund_reason: input.reason.slice(0, 256),
    });
    this.assertBusinessSuccess(node, 'refund');
    const providerRefundId = typeof node.trade_no === 'string' ? node.trade_no : input.outRefundNo;
    return { status: 'success', providerRefundId };
  }

  async queryRefund(outRefundNo: string): Promise<RefundResult> {
    const node = await this.requestNode('alipay.trade.fastpay.refund.query', { out_request_no: outRefundNo });
    if (node.code !== '10000') {
      if (node.sub_code === 'ACQ.TRADE_NOT_EXIST') return { status: 'processing' };
      this.assertBusinessSuccess(node, 'refund query');
    }
    const status = typeof node.refund_status === 'string' ? node.refund_status : '';
    if (status === 'REFUND_SUCCESS') return { status: 'success' };
    if (status === 'REFUND_FAIL' || status === 'REFUND_CLOSED') {
      return { status: 'failed', failureReason: status };
    }
    return { status: 'processing' };
  }

  async verifyNotify(raw: RawNotifyRequest): Promise<PaymentNotifyEvent> {
    const params = parseAlipayNotifyForm(raw.body);
    return verifyAlipayNotify({
      params,
      alipayPublicKey: this.config.alipayPublicKey,
      appId: this.config.appId,
    });
  }

  ackNotify(ok: boolean): NotifyAck {
    return {
      status: 200,
      body: ok ? 'success' : 'failure',
      contentType: 'text/plain',
    };
  }

  async fetchBill(billDate: string): Promise<ProviderBillRow[]> {
    const node = await this.requestNode('alipay.data.dataservice.bill.downloadurl.query', {
      bill_type: 'trade',
      bill_date: billDate,
    });
    this.assertBusinessSuccess(node, 'bill download url');
    const url = typeof node.bill_download_url === 'string' ? node.bill_download_url : '';
    if (!url) {
      throw new BillingError('payment_provider_error', 'Alipay bill response is missing bill_download_url.', 502);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET' });
    } catch {
      throw new BillingError('payment_provider_error', 'Alipay bill download failed.', 502);
    }
    if (!response.ok) {
      throw new BillingError('payment_provider_error', `Alipay bill download failed (HTTP ${response.status}).`, 502);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    let csv: string | null = null;
    if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
      csv = extractCsvFromZip(bytes);
    } else {
      csv = decodeBillCsvBytes(bytes);
    }
    if (!csv) {
      throw new BillingError('payment_provider_error', 'Alipay bill archive did not contain a CSV file.', 502);
    }
    return parseAlipayBillCsv(csv);
  }
}
