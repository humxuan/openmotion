import { Hono, type Context } from 'hono';
import { isBillingError } from '../errors.ts';
import type { PaymentsService } from './service.ts';

export interface PaymentPublicRoutesDeps {
  readonly payments: PaymentsService;
}

/**
 * Public payment callback endpoints mounted under `/motion-api`:
 * - POST /payments/wechat/notify  (verified signature + APIv3 decryption)
 * - POST /payments/alipay/notify  (RSA2 verified form callback)
 * - GET/POST /payments/:provider/return (display-only, never changes order state)
 */
export function createPaymentPublicRoutes(deps: PaymentPublicRoutesDeps): Hono {
  const app = new Hono();

  const handleNotify = async (providerId: 'wechat' | 'alipay', c: Context) => {
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const body = await c.req.text();
    try {
      const result = await deps.payments.handleNotify(providerId, { headers, body });
      const { ack } = result;
      return new Response(ack.body, {
        status: ack.status,
        headers: { 'content-type': ack.contentType },
      });
    } catch (error) {
      const provider = deps.payments.providers.get(providerId);
      if (provider) {
        const ack = provider.ackNotify(false);
        return new Response(ack.body, {
          status: ack.status,
          headers: { 'content-type': ack.contentType },
        });
      }
      if (isBillingError(error)) {
        return new Response(JSON.stringify(error.toJSON()), {
          status: error.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 'payment_provider_error', error: 'Payment notification failed.' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
  };

  app.post('/payments/wechat/notify', async (c) => handleNotify('wechat', c));
  app.post('/payments/alipay/notify', async (c) => handleNotify('alipay', c));

  for (const method of ['GET', 'POST'] as const) {
    app.on(method, '/payments/:provider/return', (c) => {
      const provider = c.req.param('provider');
      if (provider !== 'wechat' && provider !== 'alipay') {
        return c.json({ code: 'payment_not_found', error: 'Unknown payment provider.' }, 404);
      }
      return c.json({
        provider,
        status: 'pending_confirmation',
        outTradeNo: c.req.query('out_trade_no') ?? null,
        // The sync return page is informational only; order state changes solely via verified notify/query.
      });
    });
  }

  return app;
}
