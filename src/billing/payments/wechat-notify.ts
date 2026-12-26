import { BillingError } from '../errors.ts';
import { decryptWechatResource } from './signature.ts';
import type { PaymentNotifyEvent } from './types.ts';

interface WechatNotificationBody {
  id?: string;
  event_type?: string;
  resource_type?: string;
  resource?: {
    algorithm?: string;
    ciphertext?: string;
    nonce?: string;
    associated_data?: string;
  };
}

interface WechatTransactionResource {
  mchid?: string;
  appid?: string;
  out_trade_no?: string;
  transaction_id?: string;
  trade_state?: string;
  success_time?: string;
  amount?: { total?: number; currency?: string };
}

interface WechatRefundResource {
  mchid?: string;
  out_trade_no?: string;
  transaction_id?: string;
  out_refund_no?: string;
  refund_id?: string;
  refund_status?: string;
  success_time?: string;
  amount?: { total?: number; refund?: number };
}

const NOTIFY_TYPES = new Set([
  'payment.succeeded',
  'payment.closed',
  'refund.succeeded',
  'refund.failed',
  'unknown',
]);
export function parseWechatNotify(input: {
  body: string;
  apiV3Key: string;
  mchId: string;
  appId: string;
}): PaymentNotifyEvent {
  let body: WechatNotificationBody;
  try {
    body = JSON.parse(input.body) as WechatNotificationBody;
  } catch {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification body is not valid JSON.');
  }
  if (!body || typeof body !== 'object' || !body.id || !body.event_type) {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification is missing required fields.');
  }
  const eventType = body.event_type;
  const resource = body.resource;
  if (!resource?.ciphertext || !resource.nonce) {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification is missing encrypted resource.');
  }
  let decryptedText: string;
  try {
    decryptedText = decryptWechatResource({
      apiV3Key: input.apiV3Key,
      ciphertext: resource.ciphertext,
      nonce: resource.nonce,
      ...(resource.associated_data ? { associatedData: resource.associated_data } : {}),
    });
  } catch (error) {
    if (error instanceof BillingError) throw error;
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification could not be decrypted.');
  }
  let data: WechatTransactionResource & WechatRefundResource;
  try {
    data = JSON.parse(decryptedText) as WechatTransactionResource & WechatRefundResource;
  } catch {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification resource is malformed.');
  }
  if (!data || typeof data !== 'object') {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification resource is malformed.');
  }
  // Reject notifications that were not issued for this merchant/app.
  if (data.mchid !== undefined && data.mchid !== input.mchId) {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification merchant mismatch.');
  }
  if (eventType.startsWith('TRANSACTION.') && data.appid !== undefined && data.appid !== input.appId) {
    throw new BillingError('payment_verification_failed', 'WeChat Pay notification appid mismatch.');
  }
  const raw = {
    id: body.id,
    eventType,
    resourceType: body.resource_type ?? null,
    data,
  };
  if (eventType.startsWith('TRANSACTION.')) {
    if (eventType === 'TRANSACTION.SUCCESS' && data.out_trade_no && data.transaction_id) {
      const amountMinor = typeof data.amount?.total === 'number' ? data.amount.total : undefined;
      return {
        type: 'payment.succeeded',
        provider: 'wechat',
        providerEventId: body.id,
        outTradeNo: data.out_trade_no,
        providerTradeNo: data.transaction_id,
        ...(amountMinor !== undefined ? { amountMinor } : {}),
        ...(data.success_time ? { paidAt: new Date(data.success_time) } : {}),
        raw,
      };
    }
    if (data.out_trade_no && data.trade_state && ['CLOSED', 'REVOKED', 'PAYERROR'].includes(data.trade_state)) {
      return {
        type: 'payment.closed',
        provider: 'wechat',
        providerEventId: body.id,
        outTradeNo: data.out_trade_no,
        raw,
      };
    }
  }
  if (eventType.startsWith('REFUND.')) {
    if (!data.out_refund_no) {
      throw new BillingError('payment_verification_failed', 'WeChat Pay refund notification is missing out_refund_no.');
    }
    const succeeded = eventType === 'REFUND.SUCCESS' && data.refund_status === 'SUCCESS';
    const failed = eventType === 'REFUND.ABNORMAL' || eventType === 'REFUND.CLOSED' || data.refund_status === 'ABNORMAL' || data.refund_status === 'CLOSED';
    if (succeeded || failed) {
      return {
        type: succeeded ? 'refund.succeeded' : 'refund.failed',
        provider: 'wechat',
        providerEventId: body.id,
        outRefundNo: data.out_refund_no,
        ...(data.out_trade_no ? { outTradeNo: data.out_trade_no } : {}),
        ...(data.refund_id ? { providerTradeNo: data.refund_id } : {}),
        ...(typeof data.amount?.refund === 'number' ? { amountMinor: data.amount.refund } : {}),
        raw,
      };
    }
  }
  return {
    type: 'unknown',
    provider: 'wechat',
    providerEventId: body.id,
    ...(data.out_trade_no ? { outTradeNo: data.out_trade_no } : {}),
    ...(data.out_refund_no ? { outRefundNo: data.out_refund_no } : {}),
    raw,
  };
}
