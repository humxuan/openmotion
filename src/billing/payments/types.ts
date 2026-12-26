export type PaymentProviderId = 'wechat' | 'alipay';
export type PaymentScene = 'native' | 'jsapi' | 'h5' | 'page' | 'wap';
export type PaymentOrderPurpose = 'subscription' | 'credits' | 'seats' | 'other';

export interface PaymentClientMeta {
  openId?: string;
  buyerId?: string;
  buyerOpenId?: string;
  clientIp?: string;
  returnUrl?: string;
}

export interface CreatePaymentInput {
  orderId: string;
  outTradeNo: string;
  amountMinor: number;
  subject: string;
  scene: PaymentScene;
  clientMeta?: PaymentClientMeta;
  expiresAt: Date;
}

export interface CreatedPayment {
  mode: 'qr' | 'redirect' | 'jsapi_params';
  qrCode?: string;
  redirectUrl?: string;
  jsapiParams?: Record<string, string>;
}

export interface PaymentQueryResult {
  status: 'pending' | 'paid' | 'closed' | 'refunded';
  providerTradeNo?: string;
  paidAmountMinor?: number;
  paidAt?: Date;
}

export interface RefundRequest {
  outTradeNo: string;
  outRefundNo: string;
  amountMinor: number;
  totalMinor: number;
  reason: string;
}

export interface RefundResult {
  status: 'processing' | 'success' | 'failed';
  providerRefundId?: string;
  failureReason?: string;
}

export type PaymentNotifyEventType =
  | 'payment.succeeded'
  | 'payment.closed'
  | 'refund.succeeded'
  | 'refund.failed'
  | 'unknown';

export interface PaymentNotifyEvent {
  type: PaymentNotifyEventType;
  provider: PaymentProviderId;
  providerEventId: string;
  outTradeNo?: string;
  outRefundNo?: string;
  providerTradeNo?: string;
  amountMinor?: number;
  paidAt?: Date;
  raw?: unknown;
}

export interface RawNotifyRequest {
  headers: Record<string, string>;
  body: string;
}

export interface NotifyAck {
  status: number;
  body: string;
  contentType: string;
}

export interface ProviderBillRow {
  outTradeNo?: string;
  outRefundNo?: string;
  providerTradeNo?: string;
  type: 'payment' | 'refund';
  amountMinor: number;
  status: string;
  occurredAt?: Date;
}

export interface PaymentProvider {
  readonly id: PaymentProviderId;
  createPayment(input: CreatePaymentInput): Promise<CreatedPayment>;
  query(outTradeNo: string): Promise<PaymentQueryResult>;
  close(outTradeNo: string): Promise<void>;
  refund(input: RefundRequest): Promise<RefundResult>;
  queryRefund?(outRefundNo: string): Promise<RefundResult>;
  verifyNotify(raw: RawNotifyRequest): Promise<PaymentNotifyEvent>;
  ackNotify(ok: boolean): NotifyAck;
  fetchBill?(billDate: string): Promise<ProviderBillRow[]>;
}

/** Parse a PEM key that may contain escaped newlines from environment variables. */
export function normalizePem(value: string): string {
  return value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
}

/** Format minutes as an ISO local-free timestamp accepted by both payment channels. */
export function formatChinaTime(date: Date): string {
  // Both WeChat Pay and Alipay expect Beijing time (UTC+8).
  const shifted = new Date(date.getTime() + 8 * 60 * 60_000);
  const iso = shifted.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

export function yuanStringFromMinor(amountMinor: number): string {
  const sign = amountMinor < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(amountMinor));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function minorFromYuan(value: string | number): number | null {
  const raw = typeof value === 'number' ? value.toFixed(2) : value.trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) return null;
  const negative = raw.startsWith('-');
  const unsigned = negative ? raw.slice(1) : raw;
  const [whole, frac = ''] = unsigned.split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0').slice(0, 2));
  if (!Number.isFinite(minor)) return null;
  return negative ? -minor : minor;
}
