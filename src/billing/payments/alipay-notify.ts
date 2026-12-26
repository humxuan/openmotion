import { BillingError } from '../errors.ts';
import { buildAlipaySignContent, rsaVerifySha256Base64 } from './signature.ts';
import { minorFromYuan, type PaymentNotifyEvent } from './types.ts';

export function parseAlipayNotifyForm(body: string): Record<string, string> {
  const params: Record<string, string> = {};
  const search = new URLSearchParams(body);
  for (const [key, value] of search.entries()) params[key] = value;
  return params;
}

export function verifyAlipayNotify(input: {
  params: Record<string, string>;
  alipayPublicKey: string;
  appId: string;
}): PaymentNotifyEvent {
  const params = input.params;
  if (!params.sign) {
    throw new BillingError('payment_verification_failed', 'Alipay notification is missing signature.');
  }
  if (!params.app_id || params.app_id !== input.appId) {
    throw new BillingError('payment_verification_failed', 'Alipay notification app_id mismatch.');
  }
  const content = buildAlipaySignContent(params, ['sign', 'sign_type']);
  if (!rsaVerifySha256Base64(content, params.sign, input.alipayPublicKey)) {
    throw new BillingError('payment_verification_failed', 'Alipay notification signature verification failed.');
  }
  const eventId = params.notify_id || params.trade_no || params.out_trade_no;
  if (!eventId) {
    throw new BillingError('payment_verification_failed', 'Alipay notification is missing an event identifier.');
  }
  const raw = {
    notify_id: params.notify_id ?? null,
    app_id: params.app_id,
    out_trade_no: params.out_trade_no ?? null,
    trade_no: params.trade_no ?? null,
    trade_status: params.trade_status ?? null,
    total_amount: params.total_amount ?? null,
    gmt_payment: params.gmt_payment ?? null,
  };
  const status = params.trade_status;
  if (status === 'TRADE_SUCCESS' || status === 'TRADE_FINISHED') {
    const amountMinor = params.total_amount ? minorFromYuan(params.total_amount) : null;
    if (amountMinor === null) {
      throw new BillingError('payment_verification_failed', 'Alipay notification amount is malformed.');
    }
    const paidAt = params.gmt_payment ? new Date(params.gmt_payment.replace(' ', 'T') + '+08:00') : undefined;
    if (!params.out_trade_no || !params.trade_no) {
      throw new BillingError('payment_verification_failed', 'Alipay notification is missing trade identifiers.');
    }
    return {
      type: 'payment.succeeded',
      provider: 'alipay',
      providerEventId: eventId,
      outTradeNo: params.out_trade_no,
      providerTradeNo: params.trade_no,
      amountMinor,
      ...(paidAt && !Number.isNaN(paidAt.getTime()) ? { paidAt } : {}),
      raw,
    };
  }
  if (status === 'TRADE_CLOSED' && params.out_trade_no) {
    return {
      type: 'payment.closed',
      provider: 'alipay',
      providerEventId: eventId,
      outTradeNo: params.out_trade_no,
      raw,
    };
  }
  return {
    type: 'unknown',
    provider: 'alipay',
    providerEventId: eventId,
    ...(params.out_trade_no ? { outTradeNo: params.out_trade_no } : {}),
    raw,
  };
}
