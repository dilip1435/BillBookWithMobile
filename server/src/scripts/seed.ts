import crypto from 'node:crypto';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/connection.ts';
import { createAdmin } from '../services/auth.ts';

// Usage: npm run seed            -> admin / random one-time password (printed once)
//        ADMIN_USERNAME=bob ADMIN_PASSWORD=... npm run seed
const cfg = loadConfig();
const db = openDb(cfg.dbFile);
const username = process.env.ADMIN_USERNAME ?? 'admin';

if (db.prepare('SELECT 1 FROM admins WHERE username = ?').get(username)) {
  console.log(`Admin "${username}" already exists; nothing to do.`);
} else {
  const provided = process.env.ADMIN_PASSWORD;
  const password = provided ?? crypto.randomBytes(9).toString('base64url');
  createAdmin(db, username, password, !provided); // generated password must be changed on first login
  console.log(`Created admin "${username}".`);
  if (!provided) console.log(`One-time password: ${password}   (you will be asked to change it at first login)`);
}
db.close();
