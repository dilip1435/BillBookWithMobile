import { Router } from 'express';
import type { Auth } from '../services/auth.ts';
import type { Config } from '../config.ts';
import { COOKIE_NAME } from '../services/auth.ts';
import type { AccountService } from '../services/account.ts';
import { changePasswordSchema, forgotSchema, loginSchema, resetSchema } from '../schemas.ts';
import { parse, requireAuth } from '../middleware/http.ts';

export function authRoutes(auth: Auth, cfg: Config, account: AccountService, onLogout: () => void = () => {}) {
  const r = Router();
  const cookieOpts = { httpOnly: true, sameSite: 'strict', secure: cfg.cookieSecure, path: '/', maxAge: cfg.jwtTtlHours * 3_600_000 } as const;

  r.post('/login', async (req, res) => {
    const body = parse(loginSchema, req.body);
    const { token, user } = await auth.login(body.username, body.password, req.ip ?? 'unknown');
    res.cookie(COOKIE_NAME, token, cookieOpts).json({ user });
  });

  // Forgot password: a 6-digit code is emailed to the recovery address; the code + a new password completes the reset.
  r.post('/forgot', async (req, res) => { res.json(await account.forgot(parse(forgotSchema, req.body).identifier, req.ip ?? 'unknown')); });
  r.post('/reset', async (req, res) => {
    const b = parse(resetSchema, req.body);
    res.json(await account.reset(b.identifier, b.code, b.new_password, req.ip ?? 'unknown'));
  });

  r.post('/logout', (_req, res) => {
    onLogout(); // e.g. push pending changes to Google Drive; not awaited so logging out is instant
    res.clearCookie(COOKIE_NAME, { ...cookieOpts, maxAge: undefined }).status(204).end();
  });

  r.get('/me', requireAuth(auth, { allowPasswordChange: true }), (req, res) => {
    res.json({ user: req.user });
  });

  r.post('/change-password', requireAuth(auth, { allowPasswordChange: true }), async (req, res) => {
    const body = parse(changePasswordSchema, req.body);
    await auth.changePassword(req.user!.id, body.current_password, body.new_password);
    // token_version was bumped (all old tokens revoked) -> issue a fresh session for this browser
    const { token, user } = await auth.login(req.user!.username, body.new_password, req.ip ?? 'unknown');
    res.cookie(COOKIE_NAME, token, cookieOpts).json({ user });
  });

  return r;
}
