import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router, raw } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { withTx } from '../lib/db.js';
import { AppError, notFound, parse } from '../lib/errors.js';
import { publish } from '../lib/redis.js';
import { newId } from '../lib/util.js';

const TOLERANCE_SECONDS = 300;

export const sign = (t: number, body: string | Buffer, secret = config.PAYMENT_WEBHOOK_SECRET) =>
  createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex');

const badSignature = (why: string) => new AppError(401, 'INVALID_SIGNATURE', why);

/** The timestamp is part of the signed text, so an old event cannot be given a fresh time. */
export function verifySignature(header: string | undefined, body: Buffer, now = Date.now() / 1000) {
  const m = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header?.trim() ?? '');
  if (!m) throw badSignature('X-Signature is missing or malformed');
  const t = Number(m[1]);
  const matches = timingSafeEqual(Buffer.from(sign(t, body), 'hex'), Buffer.from(m[2]!, 'hex'));
  if (!matches) throw badSignature('Signature does not match');
  if (Math.abs(now - t) > TOLERANCE_SECONDS) throw badSignature('Signature timestamp is too old');
}

const eventBody = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1),
  data: z.object({ order_id: z.string().min(1), amount: z.number() }),
});

async function applyPayment(e: z.infer<typeof eventBody>): Promise<'processed' | 'duplicate'> {
  const result = await withTx(async (tx) => {
    const { rows: [o] } = await tx.query('SELECT status, payment_status, total_paise FROM orders WHERE id=$1 FOR UPDATE', [e.data.order_id]);
    if (!o) throw notFound('Order');
    const fresh = await tx.query(
      'INSERT INTO payment_events (id, order_id, type) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING', [e.id, e.data.order_id, e.type]);
    if (!fresh.rowCount) return 'duplicate';
    // Throwing rolls the event row back too, so a corrected event with the same id can still be processed.
    if (Math.round(e.data.amount * 100) !== Number(o.total_paise)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total');
    }
    if (o.payment_status !== 'PENDING') return 'duplicate';
    const next = o.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID'; // money arrived after the customer cancelled
    await tx.query('UPDATE orders SET payment_status=$2, paid_at=now() WHERE id=$1', [e.data.order_id, next]);
    await tx.query('INSERT INTO order_events (order_id, type, actor) VALUES ($1,$2,$3)', [e.data.order_id, next, 'payment-provider']);
    return 'processed';
  });
  if (result === 'processed') publish(`order:${e.data.order_id}`);
  return result as 'processed' | 'duplicate';
}

export const paymentRoutes = Router();

// raw(): the signature covers the exact bytes sent, so it is checked before any JSON parsing
paymentRoutes.post('/webhook', raw({ type: () => true, limit: '100kb' }), async (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  verifySignature(req.get('X-Signature'), body);
  let json: unknown;
  try { json = JSON.parse(body.toString('utf8')); } catch { throw new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'); }
  const event = parse(eventBody, json);
  if (event.type !== 'payment.succeeded') { res.json({ received: true, result: 'ignored' }); return; }
  const result = await applyPayment(event);
  res.json({ received: true, result, duplicate: result === 'duplicate' }); // 200 on replays, so a real provider stops retrying
});

export async function sendMockPayment(orderId: string, amount: number) {
  const body = JSON.stringify({ id: newId('evt'), type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  return fetch(`http://127.0.0.1:${config.PORT}/api/payments/webhook`, {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${t},v1=${sign(t, body)}` },
  });
}
