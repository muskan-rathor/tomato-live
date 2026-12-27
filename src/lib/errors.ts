import type { ErrorRequestHandler, RequestHandler } from 'express';
import { z } from 'zod';

/** Every error leaves the API as {"error": {code, message, details?, request_id}}. */
export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', msg, details);
export const unauthorized = (msg = 'Missing or invalid token') => new AppError(401, 'UNAUTHORIZED', msg);
export const forbidden = (msg = 'You do not have access to this resource') => new AppError(403, 'FORBIDDEN', msg);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, msg: string, details?: unknown) => new AppError(409, code, msg, details);

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (r.success) return r.data;
  throw badRequest(
    'Request validation failed',
    r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
  );
}

export const notFoundHandler: RequestHandler = (req) => {
  throw new AppError(404, 'ROUTE_NOT_FOUND', `No route for ${req.method} ${req.path}`);
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  let e: AppError;
  if (err instanceof AppError) e = err;
  else if (err?.type === 'entity.parse.failed') e = new AppError(400, 'INVALID_JSON', 'Body is not valid JSON');
  else if (err?.type === 'entity.too.large') e = new AppError(413, 'BODY_TOO_LARGE', 'Body is too large');
  else {
    console.error(`[${res.locals.requestId}]`, err);
    e = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  if (res.headersSent) { res.end(); return; }
  res.status(e.status).json({
    error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}), request_id: res.locals.requestId },
  });
};
