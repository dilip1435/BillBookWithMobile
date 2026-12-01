import type { NextFunction, Request, Response } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import type { Auth, AuthUser } from '../services/auth.ts';
import { COOKIE_NAME } from '../services/auth.ts';
import { HttpError } from '../lib/errors.ts';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new HttpError(422, 'VALIDATION_ERROR', 'Validation failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

export function requireAuth(auth: Auth, opts: { allowPasswordChange?: boolean } = {}) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
    const token = req.cookies?.[COOKIE_NAME] ?? bearer;
    const user = token ? auth.verify(token) : null;
    if (!user) return next(new HttpError(401, 'UNAUTHENTICATED', 'Login required'));
    if (user.mustChangePassword && !opts.allowPasswordChange) {
      return next(new HttpError(403, 'PASSWORD_CHANGE_REQUIRED', 'You must change the default password first'));
    }
    req.user = user;
    next();
  };
}

/** Defence in depth next to SameSite=Strict: reject state-changing requests from a foreign Origin. */
export function sameOriginOnly(req: Request, _res: Response, next: NextFunction) {
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const origin = req.headers.origin;
  if (unsafe && origin && new URL(origin).host !== req.headers.host) {
    return next(new HttpError(403, 'CROSS_ORIGIN', 'Cross-origin request blocked'));
  }
  next();
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  if (err instanceof ZodError) {
    return res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'Validation failed', details: err.issues } });
  }
  if (err instanceof RangeError) {
    return res.status(400).json({ error: { code: 'BAD_REQUEST', message: err.message } });
  }
  const e = err as { code?: string; errcode?: number; message?: string; type?: string; status?: number };
  if (e.code === 'ERR_SQLITE_ERROR') {
    // 2067 UNIQUE, 1555 PRIMARY KEY, 787 FOREIGN KEY, 275 CHECK
    if (e.errcode === 2067 || e.errcode === 1555) return res.status(409).json({ error: { code: 'CONFLICT', message: 'Duplicate value' } });
    if (e.errcode === 787) return res.status(409).json({ error: { code: 'IN_USE', message: 'Record is referenced by other data' } });
  }
  if (e.type === 'entity.parse.failed' || e.type === 'entity.too.large') {
    return res.status(e.status ?? 400).json({ error: { code: 'BAD_REQUEST', message: 'Malformed request body' } });
  }
  console.error(err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Unexpected server error' } });
}
