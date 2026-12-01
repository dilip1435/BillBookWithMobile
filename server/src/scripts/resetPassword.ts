import crypto from 'node:crypto';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/connection.ts';
import { findAdmin, hashPassword } from '../services/auth.ts';

// Last-resort recovery on the PC that holds the data (no email needed):
//   npm run reset-password                     -> admin gets a new random one-time password
//   ADMIN_USERNAME=bob ADMIN_PASSWORD=... npm run reset-password
const cfg = loadConfig();
const db = openDb(cfg.dbFile);
const who = process.env.ADMIN_USERNAME ?? 'admin';
const admin = findAdmin(db, who);

if (!admin) {
  console.error(`No admin matches "${who}".`);
  process.exitCode = 1;
} else {
  const provided = process.env.ADMIN_PASSWORD;
  const password = provided ?? crypto.randomBytes(9).toString('base64url');
  db.prepare('UPDATE admins SET password_hash = ?, must_change_password = ?, token_version = token_version + 1 WHERE id = ?').run(hashPassword(password), provided ? 0 : 1, admin.id);
  console.log(`Password reset for "${admin.username}". All existing sessions were signed out.`);
  if (!provided) console.log(`One-time password: ${password}   (you will be asked to change it at next login)`);
}
db.close();
