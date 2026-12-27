import { z } from 'zod';

const flag = z.string().optional().transform((v) => v === 'true' || v === '1');

const env = z.object({
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  EVAL_HOOKS_ENABLED: flag, // turns on POST /api/eval/actors
  MOCK_PAYMENTS_ENABLED: flag, // turns on POST /api/orders/:id/pay
  DEMO_PASSWORD: z.string().optional(), // when set, one demo login per role is created on boot
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-3.8-flash'),
  GEMINI_FALLBACK_MODEL: z.string().default('gemini-3.5-flash-lite'), // used when the first model is busy
  OFFER_TTL_SECONDS: z.coerce.number().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().default(60),
  RIDER_LOST_SECONDS: z.coerce.number().default(300), // silent this long before pickup: the order is given to someone else
  DISPATCH_RADIUS_KM: z.coerce.number().default(5),
  DISPATCH_GIVE_UP_SECONDS: z.coerce.number().default(300),
}).safeParse(process.env);

if (!env.success) {
  console.error('Invalid environment:', z.prettifyError(env.error));
  process.exit(1);
}

export const config = env.data;
