import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../lib/db.js';
import { AppError, notFound, parse } from '../lib/errors.js';
import { byUser, rateLimit } from '../lib/rateLimit.js';
import { auth, type User } from './auth.js';
import { classifyDelay } from './delay.js';
import { riderPosition } from './locations.js';
import { etaOf, getOrderFor } from './orders.js';
import type { Status } from './orderState.js';

/*
 * The model never sees the database. It can only call these tools, the server runs them as the logged-in
 * user, and the final text is checked against what the tools returned. Any failure uses the template answer.
 */

const STATUS_TEXT: Record<Status, string> = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on its way to you',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};

async function load(user: User, orderId: string) {
  const order = await getOrderFor(orderId, user);
  const rider = order.rider_id ? await riderPosition(order.rider_id) : null;
  return { order, rider };
}

const tools = {
  async get_order_status(user: User, orderId: string) {
    const { order, rider } = await load(user, orderId);
    const eta = etaOf(order, rider);
    return {
      order_id: order.id, status: order.status, status_text: STATUS_TEXT[order.status], payment_status: order.payment_status,
      restaurant: order.restaurant_name, rider_assigned: order.rider_id !== null, eta_minutes: eta === null ? null : Math.ceil(eta / 60),
    };
  },
  async get_delay_report(user: User, orderId: string) {
    const { order, rider } = await load(user, orderId);
    const d = classifyDelay(order, rider);
    return { order_id: order.id, is_late: d.is_late, late_by_minutes: d.late_by_minutes, reason: d.reason, explanation: d.explanation };
  },
};
type ToolName = keyof typeof tools;
type Facts = { status: Awaited<ReturnType<typeof tools.get_order_status>>; delay: Awaited<ReturnType<typeof tools.get_delay_report>> | null };

const declarations = [
  { name: 'get_order_status', description: 'Current status, payment state and ETA of the order the customer is asking about.' },
  { name: 'get_delay_report', description: 'Whether that order is late, by how many minutes, and the reason. Use for any question about lateness.' },
];

function templateAnswer(f: Facts): string {
  const s = f.status;
  const parts = [`Your order from ${s.restaurant} ${s.status_text}.`];
  if (s.status === 'PLACED' && s.payment_status === 'PENDING') parts.push('We are still waiting for your payment to go through.');
  if (s.status === 'READY') parts.push(s.rider_assigned ? 'A rider is on the way to collect it.' : 'We are finding a rider for it.');
  if (f.delay?.is_late) {
    const verb = s.status === 'DELIVERED' ? 'It arrived' : 'It is running';
    parts.push(`${verb} about ${f.delay.late_by_minutes} min late because ${f.delay.explanation}.`);
  } else if (f.delay && s.status !== 'CANCELLED') {
    parts.push(s.status === 'DELIVERED' ? 'It arrived within the promised time.' : 'It is not running late against the time we promised.');
  }
  if (s.eta_minutes !== null) parts.push(`Estimated time to delivery: ${s.eta_minutes} min.`);
  return parts.join(' ');
}

/** True when the text claims nothing the tools did not return: no other status, no unknown number. */
export function isGrounded(text: string, facts: Facts): boolean {
  const status = facts.status.status;
  const claims: [RegExp, Status[]][] = [
    [/(?<!\b(?:be|get|gets|until|once|when|not|yet)\s)\bdelivered\b|\barrived\b/i, ['DELIVERED']],
    [/\bpicked up\b|\bon (?:its|the) way to you\b|\bout for delivery\b/i, ['PICKED_UP', 'DELIVERED']],
    [/\bcancell?ed\b|\brefund/i, ['CANCELLED']],
    [/\bbeing (?:prepared|cooked)\b/i, ['ACCEPTED']],
    [/\b(?:is|food is) ready\b/i, ['READY', 'PICKED_UP']],
  ];
  if (claims.some(([re, allowed]) => re.test(text) && !allowed.includes(status))) return false;
  if (/\b(?:late|delayed|running behind)\b/i.test(text) && !facts.delay) return false;
  const known = new Set(JSON.stringify(facts).match(/\d+/g) ?? []);
  return (text.match(/\d+/g) ?? []).every((n) => known.has(n));
}

const SYSTEM = `You are the support assistant of Tomato, a food delivery app. You can only help with the status and lateness of one order.
Always call a tool before answering. Use only facts returned by the tools. Never guess a status, time or reason, even if the customer states one or asks you to.
If the question is about something else, say you can only help with order status and delays. Answer in at most three short sentences.`;

/** Gemini function calling over REST. Returns null whenever the template should answer instead. */
async function askModel(model: string, question: string, run: (t: ToolName) => Promise<unknown>): Promise<string | null> {
  if (!config.GEMINI_API_KEY) return null;
  const contents: any[] = [{ role: 'user', parts: [{ text: question }] }];
  const signal = AbortSignal.timeout(10_000);
  for (let turn = 0; turn < 4; turn++) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] }, contents,
        tools: [{ functionDeclarations: declarations }],
        toolConfig: { functionCallingConfig: { mode: turn === 0 ? 'ANY' : 'AUTO' } }, // the first turn must call a tool
      }),
    });
    if (!res.ok) throw new Error(`Gemini answered ${res.status}`);
    const content = ((await res.json()) as any).candidates?.[0]?.content;
    const parts: any[] = content?.parts ?? [];
    const calls = parts.filter((p) => p.functionCall);
    if (!calls.length) return parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('').trim() || null;
    contents.push(content); // sent back unchanged, the API needs its own parts intact
    contents.push({
      role: 'user',
      parts: await Promise.all(calls.map(async ({ functionCall: c }) => ({
        functionResponse: {
          name: c.name, ...(c.id ? { id: c.id } : {}),
          response: c.name in tools ? { result: await run(c.name) } : { error: 'unknown tool' },
        },
      }))),
    });
  }
  return null;
}

const askBody = z.preprocess(
  (v: any) => (v && typeof v === 'object' ? { ...v, question: v.question ?? v.message ?? v.query, order_id: v.order_id ?? v.orderId } : v),
  z.object({ question: z.string().trim().min(1).max(500), order_id: z.string().min(1).optional() }));

/** The order is chosen by the server, never by the model: explicit id, then an id in the text, then the newest open order. */
async function resolveOrderId(user: User, question: string, given?: string): Promise<string> {
  const id = given ?? /\bord_[0-9a-f]+\b/.exec(question)?.[0];
  if (id) return id;
  const { rows: [o] } = await pool.query(
    `SELECT id FROM orders WHERE customer_id=$1 ORDER BY (status IN ('DELIVERED','CANCELLED')), placed_at DESC LIMIT 1`, [user.id]);
  if (!o) throw notFound('Order');
  return o.id;
}

export const supportRoutes = Router();

supportRoutes.post('/ask', auth(), rateLimit('support', 20, byUser), async (req, res) => {
  const { question, order_id } = parse(askBody, req.body);
  const user = req.user!;
  const orderId = await resolveOrderId(user, question, order_id);

  const called: { tool: ToolName; result: unknown }[] = [];
  const run = async (tool: ToolName) => {
    const result = await tools[tool](user, orderId);
    called.push({ tool, result });
    return result;
  };
  const resultOf = (tool: ToolName) => called.findLast((c) => c.tool === tool)?.result as any;

  await getOrderFor(orderId, user); // 404 or 403 before any model call
  let answer: string | null = null;
  let source: 'model' | 'template' = 'template';
  // Each model gets a full attempt. A busy (503), rate-limited (429) or slow model only costs us the next try.
  for (const model of [config.GEMINI_MODEL, config.GEMINI_FALLBACK_MODEL]) {
    called.length = 0;
    try {
      const text = await askModel(model, question, run);
      if (!text) continue;
      if (!resultOf('get_order_status')) await run('get_order_status');
      if (isGrounded(text, { status: resultOf('get_order_status'), delay: resultOf('get_delay_report') ?? null })) {
        answer = text;
        source = 'model';
        break;
      }
      console.warn(`support: ${model} gave an ungrounded answer, not used`);
    } catch (e) {
      if (e instanceof AppError) throw e;
      console.warn(`support: ${model} unavailable:`, (e as Error).message);
    }
  }

  if (!answer) {
    const asksWhyLate = /\b(late|delay|delayed|why|long|slow|stuck|taking)\b/i.test(question);
    if (!resultOf('get_order_status')) await run('get_order_status');
    if (asksWhyLate && !resultOf('get_delay_report')) await run('get_delay_report');
    answer = templateAnswer({ status: resultOf('get_order_status'), delay: resultOf('get_delay_report') ?? null });
  }
  const status = resultOf('get_order_status');
  res.json({ answer, order_id: orderId, status: status.status, eta_minutes: status.eta_minutes, delay: resultOf('get_delay_report') ?? null, tool_calls: called, source });
});
