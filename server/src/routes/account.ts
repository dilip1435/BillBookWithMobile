import { Router } from 'express';
import type { AccountService } from '../services/account.ts';
import { emailRemoveSchema, emailStartSchema, emailVerifySchema, profileSchema, smtpSchema, smtpTestSchema } from '../schemas.ts';
import { parse } from '../middleware/http.ts';

/** Signed-in account settings. Mounted behind requireAuth. */
export function accountRoutes(account: AccountService) {
  const r = Router();
  r.get('/account', (req, res) => { res.json(account.profile(req.user!.id)); });
  r.put('/account', (req, res) => { res.json(account.updateProfile(req.user!.id, parse(profileSchema, req.body))); });

  r.post('/account/email/send-code', async (req, res) => {
    const b = parse(emailStartSchema, req.body);
    res.json(await account.startEmailChange(req.user!.id, b.email, b.current_password));
  });
  r.post('/account/email/verify', async (req, res) => { res.json(await account.confirmEmailChange(req.user!.id, parse(emailVerifySchema, req.body).code)); });
  r.post('/account/email/remove', async (req, res) => { res.json(await account.removeEmail(req.user!.id, parse(emailRemoveSchema, req.body).current_password)); });

  r.put('/account/smtp', (req, res) => { res.json({ smtp: account.saveSmtp(parse(smtpSchema, req.body)) }); });
  r.post('/account/smtp/test', async (req, res) => { res.json(await account.sendTest(req.user!.id, parse(smtpTestSchema, req.body).to)); });
  return r;
}
