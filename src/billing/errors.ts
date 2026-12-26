/**
 * Billing domain errors. Wire codes follow the SaaS blueprint:
 * `insufficient_credits` (402), `plan_limit_exceeded` (403), plus operational codes.
 */
export type BillingErrorCode =
  | 'insufficient_credits'
  | 'plan_limit_exceeded'
  | 'billing_account_restricted'
  | 'spend_cap_exceeded'
  | 'invalid_billing_argument'
  | 'plan_not_found'
  | 'pack_not_found'
  | 'hold_not_found'
  | 'billing_unavailable'
  | 'payment_provider_error'
  | 'payment_amount_mismatch'
  | 'payment_not_found'
  | 'payment_verification_failed'
  | 'order_not_payable'
  | 'refund_not_allowed'
  | 'idempotency_conflict';

export class BillingError extends Error {
  readonly code: BillingErrorCode;
  readonly status: number;

  constructor(code: BillingErrorCode, message?: string, status?: number) {
    super(message ?? defaultBillingMessage(code));
    this.name = 'BillingError';
    this.code = code;
    this.status = status ?? defaultBillingStatus(code);
  }

  toJSON(): Record<string, unknown> {
    return { code: this.code, error: this.message };
  }
}

export function defaultBillingStatus(code: BillingErrorCode): number {
  switch (code) {
    case 'insufficient_credits':
    case 'spend_cap_exceeded':
      return 402;
    case 'plan_limit_exceeded':
    case 'billing_account_restricted':
      return 403;
    case 'payment_provider_error':
      return 502;
    case 'payment_amount_mismatch':
    case 'order_not_payable':
    case 'refund_not_allowed':
    case 'idempotency_conflict':
      return 409;
    case 'payment_not_found':
    case 'plan_not_found':
    case 'pack_not_found':
    case 'hold_not_found':
      return 404;
    case 'payment_verification_failed':
      return 401;
    case 'billing_unavailable':
      return 503;
    default:
      return 400;
  }
}

export function defaultBillingMessage(code: BillingErrorCode): string {
  switch (code) {
    case 'insufficient_credits':
      return 'Insufficient credits for this request. Top up or upgrade your plan.';
    case 'plan_limit_exceeded':
      return 'The current plan does not allow this request.';
    case 'billing_account_restricted':
      return 'The workspace billing account is restricted.';
    case 'spend_cap_exceeded':
      return 'The workspace spend cap for this period has been reached.';
    case 'plan_not_found':
      return 'Plan not found.';
    case 'pack_not_found':
      return 'Credit pack not found.';
    case 'hold_not_found':
      return 'Billing hold not found.';
    case 'billing_unavailable':
      return 'Billing is not available for this workspace.';
    case 'payment_provider_error':
      return 'The payment provider is unavailable or rejected the request.';
    case 'payment_amount_mismatch':
      return 'The payment amount does not match the order.';
    case 'payment_not_found':
      return 'Payment order not found.';
    case 'payment_verification_failed':
      return 'Payment notification signature verification failed.';
    case 'order_not_payable':
      return 'The payment order is not in a state that allows this action.';
    case 'refund_not_allowed':
      return 'The order is not eligible for a refund.';
    case 'idempotency_conflict':
      return 'The idempotency key was already used with a different request.';
    default:
      return 'Invalid billing argument.';
  }
}

export function isBillingError(error: unknown): error is BillingError {
  return error instanceof BillingError;
}
