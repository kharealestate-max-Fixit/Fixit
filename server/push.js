// FixIt — Web Push (web-push + VAPID)
// VAPID keys come from env in production; in dev they are generated once and
// persisted to .vapid.json so existing browser subscriptions survive restarts.
import webpush from 'web-push';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, query } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VAPID_FILE = path.join(__dirname, '.vapid.json');
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@fixit.app';

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// One stored secret is enough: the public key is computed from the private
// key, so production only needs VAPID_PRIVATE_KEY (any base64 256-bit value,
// such as one Render generates). Anything else is hashed down to 256 bits.
function keysFromSecret(secret) {
  const text = String(secret).trim();
  const candidates = [
    Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64'),
    crypto.createHash('sha256').update(text).digest(),
  ];
  for (const raw of candidates) {
    if (raw.length !== 32) continue;
    try {
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.setPrivateKey(raw);
      return { publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(raw) };
    } catch { /* not a valid key: try the hashed form */ }
  }
  return null;
}

function loadOrCreateKeys() {
  let pub = process.env.VAPID_PUBLIC_KEY;
  let priv = process.env.VAPID_PRIVATE_KEY;
  if (pub && priv) return { publicKey: pub, privateKey: priv };
  if (priv) {
    const derived = keysFromSecret(priv);
    if (derived) return derived;
  }

  if (fs.existsSync(VAPID_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
      if (saved.publicKey && saved.privateKey) return saved;
    } catch { /* regenerate below */ }
  }
  const keys = webpush.generateVAPIDKeys();
  try { fs.writeFileSync(VAPID_FILE, JSON.stringify(keys, null, 2)); } catch { /* read-only fs */ }
  return keys;
}

const { publicKey, privateKey } = loadOrCreateKeys();
webpush.setVapidDetails(SUBJECT, publicKey, privateKey);

export const VAPID_PUBLIC_KEY = publicKey;

// Send a push to every subscription for a user; prune ones the browser has
// expired (404/410). Best-effort — never throws into the caller.
export async function sendPush(userId, payload) {
  let subs;
  try {
    subs = await all('SELECT endpoint, p256dh, auth FROM push_subs WHERE user_id=$1', [userId]);
  } catch {
    return;
  }
  const body = JSON.stringify(payload);
  await Promise.all(subs.map(async (s) => {
    const subscription = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
    try {
      await webpush.sendNotification(subscription, body);
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        try { await query('DELETE FROM push_subs WHERE endpoint=$1', [s.endpoint]); } catch { /* ignore */ }
      }
    }
  }));
}
